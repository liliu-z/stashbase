import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vite-plus/test';

import { applyAppearanceSurface } from '@/shared/runtime/appearance-surface';
import { appearanceSurface as fixture } from '@/test/fakes/settings';

import { MermaidDiagram } from './mermaid-diagram';

const mermaidInitialize = vi.fn();
const mermaidRender = vi.fn();

vi.mock('mermaid', () => ({
  default: {
    initialize: mermaidInitialize,
    render: mermaidRender,
  },
}));

describe('MermaidDiagram', () => {
  beforeEach(() => {
    mermaidInitialize.mockReset();
    mermaidRender.mockReset();
    applyAppearanceSurface({ ...fixture(), theme: 'light' });
  });

  afterEach(() => {
    cleanup();
  });

  it('initializes mermaid with strict security and renders SVG', async () => {
    mermaidRender.mockResolvedValueOnce({ svg: '<svg data-testid="diagram-svg"><g /></svg>' });

    render(
      <MermaidDiagram
        source="flowchart TD\nA --> B"
        fallback={<pre>fallback-code</pre>}
        actions={<button type="button">Copy block</button>}
      />,
    );

    expect(screen.getByText('fallback-code')).toBeTruthy();

    await waitFor(() => expect(screen.getByTestId('diagram-svg')).toBeTruthy());
    expect(mermaidInitialize).toHaveBeenCalledWith({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'default',
      flowchart: { htmlLabels: false },
    });
    expect(screen.queryByText('fallback-code')).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy block' })).toBeTruthy();
  });

  it('re-renders with dark theme when appearance changes', async () => {
    mermaidRender
      .mockResolvedValueOnce({ svg: '<svg data-testid="light-svg" />' })
      .mockResolvedValueOnce({ svg: '<svg data-testid="dark-svg" />' });

    const { container } = render(
      <MermaidDiagram source="graph LR\nA-->B" fallback={<pre>raw</pre>} />,
    );

    await waitFor(() => expect(screen.getByTestId('light-svg')).toBeTruthy());
    expect(container.querySelector('[data-mermaid-theme="light"]')).not.toBeNull(); // dom-contract: theme attribute on MermaidDiagram root

    act(() => {
      applyAppearanceSurface({ ...fixture(), theme: 'dark' });
    });

    await waitFor(() => expect(screen.getByTestId('dark-svg')).toBeTruthy());
    expect(mermaidInitialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: 'dark' }));
    expect(container.querySelector('[data-mermaid-theme="dark"]')).not.toBeNull(); // dom-contract: theme attribute on MermaidDiagram root
  });

  it('falls back quietly to raw code block on invalid syntax without breaking subsequent renders', async () => {
    mermaidRender
      .mockRejectedValueOnce(new Error('Parse error'))
      .mockResolvedValueOnce({ svg: '<svg data-testid="recovered-svg" />' });

    const { rerender } = render(
      <MermaidDiagram source="flowchart TD\nA -->" fallback={<pre>incomplete-source</pre>} />,
    );

    await waitFor(() => expect(mermaidRender).toHaveBeenCalledTimes(1));
    expect(screen.getByText('incomplete-source')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'View source' })).toBeNull();
    expect(document.body.querySelector('.error-icon, .error-text')).toBeNull(); // dom-contract: Mermaid injects error elements into body when suppressErrorRendering is off

    rerender(
      <MermaidDiagram source="flowchart TD\nA --> B" fallback={<pre>complete-source</pre>} />,
    );

    await waitFor(() => expect(screen.getByTestId('recovered-svg')).toBeTruthy());
    expect(screen.queryByText('complete-source')).toBeNull();
  });

  it('toggles between diagram view and raw source view while keeping actions', async () => {
    const user = userEvent.setup();
    mermaidRender.mockResolvedValueOnce({ svg: '<svg data-testid="toggle-svg" />' });

    render(
      <MermaidDiagram
        source="flowchart TD\nA --> B"
        fallback={<pre>fallback</pre>}
        actions={<button type="button">Copy block</button>}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('toggle-svg')).toBeTruthy());

    await user.click(screen.getByRole('button', { name: 'View source' }));
    expect(screen.queryByTestId('toggle-svg')).toBeNull();
    expect(screen.getByText(/flowchart TD/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy block' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'View diagram' }));
    expect(screen.getByTestId('toggle-svg')).toBeTruthy();
  });

  it('ignores stale render results after unmount or source update', async () => {
    let resolveFirst!: (value: { svg: string }) => void;
    mermaidRender
      .mockImplementationOnce(
        () =>
          new Promise<{ svg: string }>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce({ svg: '<svg data-testid="second-svg" />' });

    const { rerender } = render(
      <MermaidDiagram source="graph TD\nFirst" fallback={<pre>first</pre>} />,
    );

    await waitFor(() => expect(mermaidRender).toHaveBeenCalledTimes(1));

    rerender(<MermaidDiagram source="graph TD\nSecond" fallback={<pre>second</pre>} />);
    resolveFirst({ svg: '<svg data-testid="first-svg" />' });

    await waitFor(() => expect(screen.getByTestId('second-svg')).toBeTruthy());
    expect(screen.queryByTestId('first-svg')).toBeNull();
  });

  it('does not initialize or render mermaid for empty source', () => {
    render(<MermaidDiagram source="   " fallback={<pre>empty</pre>} />);

    expect(screen.getByText('empty')).toBeTruthy();
    expect(mermaidInitialize).not.toHaveBeenCalled();
    expect(mermaidRender).not.toHaveBeenCalled();
  });

  it('serializes concurrent renders cleanly', async () => {
    let activeRenders = 0;
    let maxConcurrentRenders = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });

    mermaidRender.mockImplementation(async (id: string, source: string) => {
      activeRenders += 1;
      maxConcurrentRenders = Math.max(maxConcurrentRenders, activeRenders);
      if (source.includes('A-->B')) {
        firstStarted();
        await firstGate;
      }
      activeRenders -= 1;
      return { svg: `<svg data-testid="${id}" />` };
    });

    render(
      <>
        <MermaidDiagram source="graph TD\nA-->B" fallback={<pre>one</pre>} />
        <MermaidDiagram source="graph TD\nC-->D" fallback={<pre>two</pre>} />
      </>,
    );

    await firstStartedPromise;
    expect(mermaidRender).toHaveBeenCalledTimes(1);
    releaseFirst();

    await waitFor(() => expect(mermaidRender).toHaveBeenCalledTimes(2));
    expect(maxConcurrentRenders).toBe(1);
  });

  it('supports zoom in, zoom out, reset zoom, fit-to-view, and Ctrl+wheel zoom', async () => {
    const user = userEvent.setup();
    mermaidRender.mockResolvedValueOnce({
      svg: '<svg viewBox="0 0 800 600" data-testid="zoom-svg" />',
    });

    const { container } = render(
      <MermaidDiagram source="sequenceDiagram\nA->>B: Hi" fallback={<pre>raw</pre>} />,
    );

    await waitFor(() => expect(screen.getByTestId('zoom-svg')).toBeTruthy());

    const wrapper = container.querySelector('[data-mermaid-fit]'); // dom-contract: fit/scale attributes on MermaidDiagram root
    const stage = screen.getByTestId('mermaid-stage');
    const scaled = stage.firstElementChild as HTMLElement | null;
    expect(wrapper?.getAttribute('data-mermaid-fit')).toBe('true');
    expect(wrapper?.getAttribute('data-mermaid-scale')).toBe('1');
    expect(scaled?.style.width).toBe('');

    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(wrapper?.getAttribute('data-mermaid-fit')).toBe('false');
    expect(wrapper?.getAttribute('data-mermaid-scale')).toBe('1.25');
    expect(scaled?.style.width).toBe('1000px');
    expect(screen.getByRole('button', { name: 'Reset zoom' }).textContent).toBe('125%');

    await user.click(screen.getByRole('button', { name: 'Zoom out' }));
    expect(wrapper?.getAttribute('data-mermaid-scale')).toBe('1');
    expect(scaled?.style.width).toBe('800px');

    // Ctrl+wheel zooms in; ordinary wheel does not change scale.
    fireEvent.wheel(stage, { deltaY: -100, ctrlKey: false });
    expect(wrapper?.getAttribute('data-mermaid-scale')).toBe('1');

    const ctrlWheel = new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true });
    Object.defineProperty(ctrlWheel, 'ctrlKey', { value: true });
    fireEvent(stage, ctrlWheel);
    expect(wrapper?.getAttribute('data-mermaid-scale')).toBe('1.1');
    expect(scaled?.style.width).toBe('880px');

    await user.click(screen.getByRole('button', { name: 'Reset zoom' }));
    expect(wrapper?.getAttribute('data-mermaid-scale')).toBe('1');
    expect(wrapper?.getAttribute('data-mermaid-fit')).toBe('false');
    expect(scaled?.style.width).toBe('800px');

    await user.click(screen.getByRole('button', { name: 'Fit to view' }));
    expect(wrapper?.getAttribute('data-mermaid-fit')).toBe('true');
    expect(wrapper?.getAttribute('data-mermaid-scale')).toBe('1');
    expect(scaled?.style.width).toBe('');
  });

  it('supports pointer panning when zoomed in', async () => {
    const user = userEvent.setup();
    mermaidRender.mockResolvedValueOnce({
      svg: '<svg viewBox="0 0 800 600" data-testid="pan-svg" />',
    });

    render(<MermaidDiagram source="flowchart TD\nA-->B" fallback={<pre>raw</pre>} />);
    await waitFor(() => expect(screen.getByTestId('pan-svg')).toBeTruthy());

    await user.click(screen.getByRole('button', { name: 'Zoom in' }));
    const stage = screen.getByTestId('mermaid-stage');
    stage.scrollLeft = 50;
    stage.scrollTop = 40;

    fireEvent.pointerDown(stage, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    fireEvent.pointerMove(stage, { button: 0, pointerId: 1, clientX: 130, clientY: 120 });
    fireEvent.pointerUp(stage, { button: 0, pointerId: 1 });

    expect(stage.scrollLeft).toBe(20);
    expect(stage.scrollTop).toBe(20);
  });

  it('opens and closes the fullscreen diagram view with its own zoom controls', async () => {
    const user = userEvent.setup();
    mermaidRender.mockResolvedValueOnce({ svg: '<svg data-testid="fs-svg" />' });

    render(<MermaidDiagram source="sequenceDiagram\nA->>B: Hello" fallback={<pre>raw</pre>} />);
    await waitFor(() => expect(screen.getByTestId('fs-svg')).toBeTruthy());

    await user.click(screen.getByRole('button', { name: 'Expand diagram' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('mermaid-fullscreen-stage')).toBeTruthy();

    await user.click(within(dialog).getByRole('button', { name: 'Zoom in' }));
    expect(within(dialog).getByRole('button', { name: 'Reset zoom' }).textContent).toBe('125%');

    await user.click(within(dialog).getByRole('button', { name: 'Reset zoom' }));
    expect(within(dialog).getByRole('button', { name: 'Reset zoom' }).textContent).toBe('100%');

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
