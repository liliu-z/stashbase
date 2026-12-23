import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { createVoiceTyping } from '@/features/agent/application/voice-typing';
import { expectNoA11yViolations } from '@/test/axe';
import { speechFixture } from '@/test/fakes/speech';
import { StoryFrame } from '@/test/story-canvas';

import { VoiceTypingControls, VoiceTypingMic } from './voice-typing-controls';

afterEach(() => {
  cleanup();
});

describe('VoiceTypingControls', () => {
  it('mounts fresh buttons across recording, processing, and recovery phases without a11y violations', async () => {
    const controller = new AbortController();
    const voice = createVoiceTyping({
      ports: speechFixture().ports,
      conversation: 'chat',
      folder: '/project',
      signal: controller.signal,
      getDraft: () => '',
      append() {},
      lock() {},
    });
    voice.store.setState({ phase: 'recording', seconds: 5, levels: [0.4] });

    const view = render(
      <StoryFrame size="default">
        <VoiceTypingControls voice={voice} />
      </StoryFrame>,
    );

    const stopButton = screen.getByRole('button', { name: 'Stop recording' });
    const recordingCancelButton = screen.getByRole('button', { name: 'Cancel' });
    expect(recordingCancelButton).not.toBe(stopButton);
    await expectNoA11yViolations(view.container);

    act(() => {
      voice.store.setState({ phase: 'processing' });
    });
    const cancelButton = screen.getByRole('button', { name: 'Cancel' });
    expect(cancelButton).not.toBe(stopButton);
    expect(cancelButton).not.toBe(recordingCancelButton);
    expect(cancelButton.hasAttribute('aria-label')).toBe(false);
    await expectNoA11yViolations(view.container);

    act(() => {
      voice.store.setState({ phase: 'failed', completedText: 'Partial words.' });
    });
    const retryButton = screen.getByRole('button', { name: 'Retry transcription' });
    expect(retryButton).not.toBe(cancelButton);
    expect(retryButton).not.toBe(stopButton);
    expect(screen.getByRole('button', { name: 'Keep completed text' })).toBeTruthy();
    const discardButton = screen.getByRole('button', { name: 'Discard recording' });
    expect(discardButton).toBeTruthy();
    await expectNoA11yViolations(view.container);

    act(() => {
      voice.store.setState({ completedText: '' });
    });
    expect(screen.queryByRole('button', { name: 'Keep completed text' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Discard recording' })).toBe(discardButton);
    await expectNoA11yViolations(view.container);
  });

  it('cancels an active recording from the Cancel button', async () => {
    const controller = new AbortController();
    const fixture = speechFixture();
    const voice = createVoiceTyping({
      ports: fixture.ports,
      conversation: 'chat',
      folder: '/project',
      signal: controller.signal,
      getDraft: () => 'Existing draft',
      append() {},
      lock() {},
    });
    await voice.start();

    render(
      <StoryFrame size="default">
        <VoiceTypingControls voice={voice} />
      </StoryFrame>,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(voice.store.getState().phase).toBe('idle');
    expect(voice.store.getState().error).toBeNull();
    expect(fixture.speech.finish).not.toHaveBeenCalled();
  });

  it('shows transient idle notices at the mic trigger and clears them when dismissed', async () => {
    const controller = new AbortController();
    const voice = createVoiceTyping({
      ports: speechFixture('').ports,
      conversation: 'chat',
      folder: '/project',
      signal: controller.signal,
      getDraft: () => '',
      append() {},
      lock() {},
    });
    voice.store.setState({ phase: 'idle', error: 'No speech detected.' });

    render(
      <QueryClientProvider client={new QueryClient()}>
        <StoryFrame size="default">
          <VoiceTypingMic voice={voice} />
        </StoryFrame>
      </QueryClientProvider>,
    );

    expect((await screen.findByRole('status')).textContent).toBe('No speech detected.');
    act(() => {
      voice.store.setState({ error: null });
    });
    expect(screen.queryByRole('status')).toBeNull();
  });
});
