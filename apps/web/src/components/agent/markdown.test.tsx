/**
 * The agent's prose, rendered.
 *
 * THE FIRST TWO TESTS ARE THE POINT. This renderer's input is a language
 * model's output, shown inside an IDE next to the user's source and their
 * session token, so the property worth pinning is not "bold works" — it is that
 * NOTHING the model writes can become markup or a navigable `javascript:` URL.
 * The rest is grammar.
 */

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { Markdown } from './markdown';

afterEach(cleanup);

describe('Markdown', () => {
  it('renders HTML in the source as text, not as elements', () => {
    const { container } = render(
      <Markdown text={'Try <img src=x onerror="alert(1)"> and <script>alert(2)</script>.'} />,
    );

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('script')).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it('refuses a javascript: link and shows what was written instead', () => {
    const { container } = render(<Markdown text={'[click me](javascript:alert(1))'} />);

    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('[click me](javascript:alert(1))');
  });

  it('links http and https, and opens them out of the frame', () => {
    render(<Markdown text={'see [the docs](https://example.test/a)'} />);

    const link = screen.getByRole('link', { name: 'the docs' });
    expect(link.getAttribute('href')).toBe('https://example.test/a');
    expect(link.getAttribute('rel')).toContain('noopener');
  });

  it('renders a fenced code block with its language, verbatim', () => {
    render(<Markdown text={'before\n\n```ts\nconst a = 1 < 2;\n```\n\nafter'} />);

    const code = screen.getByTestId('md-code');
    expect(code.getAttribute('data-language')).toBe('ts');
    expect(code.textContent).toBe('const a = 1 < 2;');
  });

  it('renders an unterminated fence as code — a stream is allowed to be mid-block', () => {
    render(<Markdown text={'```\nhalf a file'} />);
    expect(screen.getByTestId('md-code').textContent).toBe('half a file');
  });

  it('groups consecutive bullets into one list', () => {
    const { container } = render(<Markdown text={'- one\n- two\n- three'} />);

    expect(container.querySelectorAll('ul')).toHaveLength(1);
    expect(container.querySelectorAll('li')).toHaveLength(3);
  });

  it('renders inline code, bold and italic', () => {
    const { container } = render(
      <Markdown text={'run `pnpm test` — it is **fast** and *quiet*'} />,
    );

    expect(container.querySelector('code')?.textContent).toBe('pnpm test');
    expect(container.querySelector('strong')?.textContent).toBe('fast');
    expect(container.querySelector('em')?.textContent).toBe('quiet');
  });

  it('renders nothing at all for an empty answer', () => {
    const { container } = render(<Markdown text="" />);
    expect(container.firstChild).toBeNull();
  });
});
