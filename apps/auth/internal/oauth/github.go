package oauth

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// GitHub's endpoints. The token exchange lives on github.com and the API on
// api.github.com — two different hosts, which is why they are two fields.
const (
	GitHubTokenURL = "https://github.com/login/oauth/access_token"
	GitHubAPIBase  = "https://api.github.com"
)

const (
	githubTimeout  = 10 * time.Second
	githubMaxBytes = 1 << 20

	// Sent on every call. GitHub's API rejects requests without a User-Agent,
	// and the value it sees is what appears in their abuse reports, so it names
	// this service rather than Go's default.
	githubUserAgent = "vessel-auth"
)

// GitHubIdentity is what one authorization code ultimately proves.
type GitHubIdentity struct {
	// ID is GitHub's numeric account id, rendered as a string for
	// `users.provider_id`. NOT the login: a login can be changed and, once
	// released, taken by somebody else — storing it would let the next holder
	// of the name sign in as the previous one.
	ID    string
	Name  string
	Email string
}

// GitHub exchanges authorization codes for identities.
//
// GitHub is NOT an OIDC provider: there is no signed assertion to verify, so
// the trust here rests on the exchange itself. The code is single-use and is
// redeemed over TLS with our client secret, and the profile is then read with
// the resulting access token — the same shape `githubAuth` uses in
// `auth.service.ts`.
type GitHub struct {
	clientID     string
	clientSecret string
	tokenURL     string
	apiBase      string
	hc           *http.Client
}

// GitHubOption customises a client; the endpoint override exists for tests.
type GitHubOption func(*GitHub)

// WithGitHubEndpoints redirects the exchange and the API at other hosts.
func WithGitHubEndpoints(tokenURL, apiBase string) GitHubOption {
	return func(c *GitHub) { c.tokenURL, c.apiBase = tokenURL, strings.TrimSuffix(apiBase, "/") }
}

// WithGitHubHTTPClient replaces the client used for both.
func WithGitHubHTTPClient(hc *http.Client) GitHubOption {
	return func(c *GitHub) { c.hc = hc }
}

// NewGitHub builds a client for one OAuth app.
func NewGitHub(clientID, clientSecret string, opts ...GitHubOption) *GitHub {
	c := &GitHub{
		clientID:     strings.TrimSpace(clientID),
		clientSecret: strings.TrimSpace(clientSecret),
		tokenURL:     GitHubTokenURL,
		apiBase:      GitHubAPIBase,
		hc:           &http.Client{Timeout: githubTimeout},
	}
	for _, o := range opts {
		o(c)
	}
	return c
}

// Exchange redeems an authorization code and reads the account behind it.
//
// redirectURI is optional and forwarded only when non-empty, because GitHub
// requires the value to MATCH the one used in the authorize step — and sending
// an empty string is not the same as sending nothing.
func (c *GitHub) Exchange(ctx context.Context, code, redirectURI string) (*GitHubIdentity, error) {
	if c == nil || c.clientID == "" || c.clientSecret == "" {
		return nil, ErrNotConfigured
	}

	accessToken, err := c.redeemCode(ctx, code, redirectURI)
	if err != nil {
		return nil, err
	}

	id, name, err := c.profile(ctx, accessToken)
	if err != nil {
		return nil, err
	}

	email, err := c.primaryVerifiedEmail(ctx, accessToken)
	if err != nil {
		return nil, err
	}

	return &GitHubIdentity{ID: id, Name: name, Email: email}, nil
}

// redeemCode swaps the code for a user access token.
func (c *GitHub) redeemCode(ctx context.Context, code, redirectURI string) (string, error) {
	payload := map[string]string{
		"client_id":     c.clientID,
		"client_secret": c.clientSecret,
		"code":          code,
	}
	if redirectURI != "" {
		payload["redirect_uri"] = redirectURI
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return "", fmt.Errorf("marshal github token request: %w", err)
	}

	req, err := c.newRequest(ctx, http.MethodPost, c.tokenURL, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	// > [!important] WITHOUT THIS HEADER GITHUB REPLIES IN
	// > application/x-www-form-urlencoded, not JSON, and the decode below reads
	// > an empty access token out of a perfectly successful exchange.
	req.Header.Set("Accept", "application/json")

	raw, status, err := c.do(req)
	if err != nil {
		// The socket, not the code. Reporting this as ErrInvalidToken would
		// tell a user their authorization code was rejected by a GitHub that
		// never answered the phone.
		return "", fmt.Errorf("%w: github token exchange: %v", ErrProviderUnavailable, err)
	}
	if status >= 500 {
		return "", fmt.Errorf("%w: github token exchange returned %d", ErrProviderUnavailable, status)
	}

	var out struct {
		AccessToken      string `json:"access_token"`
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		return "", fmt.Errorf("%w: github token response (status %d) was not JSON: %v",
			ErrInvalidToken, status, err)
	}
	// GitHub answers a REJECTED code with 200 and an `error` member, not a 4xx.
	// Checking the status alone would treat `bad_verification_code` as success.
	if out.Error != "" || out.AccessToken == "" {
		detail := out.ErrorDescription
		if detail == "" {
			detail = out.Error
		}
		if detail == "" {
			detail = "no access_token in the response"
		}
		return "", fmt.Errorf("%w: github rejected the authorization code: %s", ErrInvalidToken, detail)
	}
	return out.AccessToken, nil
}

// profile reads /user for the account id and display name.
func (c *GitHub) profile(ctx context.Context, accessToken string) (id, name string, err error) {
	raw, status, err := c.apiGet(ctx, accessToken, "/user")
	if err != nil {
		return "", "", fmt.Errorf("%w: GET /user: %v", ErrProviderUnavailable, err)
	}
	if status >= 500 {
		return "", "", fmt.Errorf("%w: GET /user returned %d", ErrProviderUnavailable, status)
	}
	if status != http.StatusOK {
		// A 4xx here is about THIS token — revoked, or scoped too narrowly —
		// and a retry will produce it again, so it stays the caller's problem.
		return "", "", fmt.Errorf("%w: GET /user returned %d", ErrProfileUnreadable, status)
	}
	var p struct {
		ID    int64  `json:"id"`
		Login string `json:"login"`
		Name  string `json:"name"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return "", "", fmt.Errorf("%w: GET /user was not JSON: %v", ErrProfileUnreadable, err)
	}
	if p.ID == 0 {
		return "", "", fmt.Errorf("%w: GET /user carried no account id", ErrProfileUnreadable)
	}
	name = strings.TrimSpace(p.Name)
	if name == "" {
		name = strings.TrimSpace(p.Login)
	}
	return strconv.FormatInt(p.ID, 10), name, nil
}

// primaryVerifiedEmail reads /user/emails and picks the address to sign in as.
//
// > [!warning] A VERIFIED ADDRESS IS THE ONLY ACCEPTABLE ANSWER, AND THIS
// > DIVERGES FROM auth.service.ts ON PURPOSE.
// > The TypeScript implementation seeds `email` from the PUBLIC PROFILE address
// > and only overwrites it if a verified one turns up, so an account with no
// > verified address can still sign in as whatever its owner typed into their
// > GitHub profile. Downstream, an unmatched provider id falls back to matching
// > on email — which LINKS the sign-in to an existing password account. Those
// > two behaviours together are an account takeover: set your GitHub profile
// > email to the victim's address, sign in, receive their session.
// >
// > So the profile address is deliberately not used as a fallback here. Only
// > `/user/emails` — which reports GitHub's own `verified` flag — can decide.
// > Same preference order as the TS version otherwise: primary AND verified
// > first, then any verified address.
func (c *GitHub) primaryVerifiedEmail(ctx context.Context, accessToken string) (string, error) {
	raw, status, err := c.apiGet(ctx, accessToken, "/user/emails")
	if err != nil {
		return "", fmt.Errorf("%w: GET /user/emails: %v", ErrProviderUnavailable, err)
	}
	if status >= 500 {
		return "", fmt.Errorf("%w: GET /user/emails returned %d", ErrProviderUnavailable, status)
	}
	if status != http.StatusOK {
		// Most often a token without the `user:email` scope. From the user's
		// point of view that is the same outcome as having no verified address:
		// there is nothing we are allowed to trust.
		return "", fmt.Errorf("%w: GET /user/emails returned %d", ErrNoVerifiedEmail, status)
	}
	var emails []struct {
		Email    string `json:"email"`
		Primary  bool   `json:"primary"`
		Verified bool   `json:"verified"`
	}
	if err := json.Unmarshal(raw, &emails); err != nil {
		return "", fmt.Errorf("%w: GET /user/emails was not JSON: %v", ErrProfileUnreadable, err)
	}

	fallback := ""
	for _, e := range emails {
		addr := strings.TrimSpace(e.Email)
		if addr == "" || !e.Verified {
			continue
		}
		if e.Primary {
			return addr, nil
		}
		if fallback == "" {
			fallback = addr
		}
	}
	if fallback == "" {
		return "", ErrNoVerifiedEmail
	}
	return fallback, nil
}

func (c *GitHub) apiGet(ctx context.Context, accessToken, path string) ([]byte, int, error) {
	req, err := c.newRequest(ctx, http.MethodGet, c.apiBase+path, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Authorization", "Bearer "+accessToken)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	return c.do(req)
}

func (c *GitHub) newRequest(ctx context.Context, method, url string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, url, body)
	if err != nil {
		return nil, fmt.Errorf("build github request: %w", err)
	}
	req.Header.Set("User-Agent", githubUserAgent)
	return req, nil
}

func (c *GitHub) do(req *http.Request) ([]byte, int, error) {
	res, err := c.hc.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer func() { _ = res.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(res.Body, githubMaxBytes))
	if err != nil {
		return nil, res.StatusCode, err
	}
	return raw, res.StatusCode, nil
}
