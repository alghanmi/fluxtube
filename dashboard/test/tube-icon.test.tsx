import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { render } from 'preact';
import { TubeIcon } from '../src/components/icon/TubeIcon';

describe('TubeIcon', () => {
  let root: HTMLElement;

  beforeEach(() => {
    root = document.createElement('div');
    document.body.appendChild(root);
  });

  afterEach(() => {
    render(null, root);
    root.remove();
  });

  it('draws confirm as a single check-mark stroke and names the glyph', () => {
    render(<TubeIcon name="confirm" />, root);
    const svg = root.querySelector('svg');
    expect(svg?.getAttribute('data-icon')).toBe('confirm');
    const paths = Array.from(svg?.querySelectorAll('path') ?? []).map((p) => p.getAttribute('d'));
    expect(paths).toEqual(['M5.5 12.5 L10 17 L18.5 7.5']);
  });

  it('labels an icon when given a title and hides it otherwise', () => {
    render(<TubeIcon name="confirm" title="Saved" />, root);
    const labelled = root.querySelector('svg');
    expect(labelled?.getAttribute('role')).toBe('img');
    expect(labelled?.getAttribute('aria-label')).toBe('Saved');

    render(<TubeIcon name="confirm" />, root);
    expect(root.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  });
});
