# Local hostnames

The development stack routes by hostname through the edge (Caddy), the same way
production does. Three names matter:

| hostname | reaches | notes |
|---|---|---|
| `api.vessel.localhost` | `vessel-api` :3000 | the API |
| `<workspaceId>.live.vessel.localhost` | preview proxy :3100 | one name per running project |
| `app.vessel.localhost` | `vessel-web` :3000 | 502 until `apps/web` has source (M3) |

## You probably do not need to edit /etc/hosts

`.localhost` is reserved by RFC 6761 and most resolvers answer **any** name under
it as loopback. On this project's Ubuntu build host, `getent hosts
api.vessel.localhost` already returns `::1` with no configuration at all, and
that includes the wildcard preview names — which matters, because you cannot put
a wildcard in `/etc/hosts`.

Check yours:

```sh
getent hosts api.vessel.localhost
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/health/live   # want 200
```

If the first command prints nothing, your resolver does not handle `.localhost`.
Add the fixed names:

```sh
sudo tee -a /etc/hosts <<'EOF'
127.0.0.1 api.vessel.localhost app.vessel.localhost
EOF
```

Preview hostnames are still a problem in that case, since each project gets its
own subdomain and `/etc/hosts` has no wildcards. Either add each workspace id as
you create it, or hit the proxy directly with an explicit Host header:

```sh
curl -H 'Host: <workspaceId>.live.vessel.localhost' http://localhost:3100/
```

## TLS

Caddy signs `.localhost` with its own internal CA, because there is no public
DNS for ACME to validate against. So `curl` needs `-k` and a browser will warn.
To stop both, trust the CA once:

```sh
docker compose -f infra/compose/docker-compose.yml cp \
  edge:/data/caddy/pki/authorities/local/root.crt /tmp/vessel-root.crt
sudo cp /tmp/vessel-root.crt /usr/local/share/ca-certificates/vessel-local.crt
sudo update-ca-certificates
```

This trusts a CA whose private key sits in a Docker volume on your machine. Fine
for a development laptop; do not do it on anything shared.

## Verifying the routing

```sh
curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/health/live
# 200

curl -sk -o /dev/null -w '%{http_code}\n' https://api.vessel.localhost/projects
# 401 — the route guard denies by default; this proves the request reached the API

curl -sk https://demo123.live.vessel.localhost/
# {"error":"Preview not available","reason":"not_registered"}
# 503, and it is the RIGHT answer: the proxy read `demo123` out of the subdomain
# and found no preview registered under it. A 502 here means the proxy never
# bound — check PREVIEW_HOST_SUFFIX is set in the compose environment.
```
