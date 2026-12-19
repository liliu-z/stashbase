import { describe, expect, it, vi } from 'vite-plus/test';

import { OnboardingWorkspaceError } from '@/features/onboarding/application/ports';
import { createOnboardingAdapter } from '@/features/onboarding/infrastructure/onboarding-api';
import type { HttpClient } from '@/platform/http/client';

describe('createOnboardingAdapter', () => {
  it('posts seed + templates and parses rootFiles and modules/<folder> results', async () => {
    const request = vi.fn<HttpClient['request']>(async () => ({
      status: 200,
      headers: {},
      body: {
        path: '/tmp/Launch HQ',
        workspaceName: 'Launch HQ',
        copiedTemplates: [
          {
            id: 'software-architect',
            name: 'Software Architect',
            relativePath: 'modules/Software Architect',
          },
        ],
        rootFiles: [
          'AGENTS.md',
          'CLAUDE.md',
          'context/profile.md',
          'workflows/setup.md',
          'index.html',
          'stashbase.modules.json',
        ],
      },
    }));
    const adapter = createOnboardingAdapter({ request });

    const result = await adapter.createWorkspace(
      {
        workspaceName: 'Launch HQ',
        location: '/tmp',
        templates: [
          {
            id: 'software-architect',
            name: 'Software Architect',
            repo: 'https://github.com/stashbase-org/template-software-architect',
          },
        ],
        seed: {
          interests: ['building-in-public'],
          goals: ['document-software-architecture'],
          otherInterest: 'local tools',
        },
      },
      new AbortController().signal,
    );

    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        path: '/api/onboarding/workspace',
        method: 'POST',
        body: expect.objectContaining({
          workspaceName: 'Launch HQ',
          seed: {
            interests: ['building-in-public'],
            goals: ['document-software-architecture'],
            otherInterest: 'local tools',
          },
        }),
      }),
    );
    expect(result.rootFiles).toContain('stashbase.modules.json');
    expect(result.copiedTemplates[0]?.relativePath).toBe('modules/Software Architect');
  });

  it('recovers from a lost POST response via the operationId receipt and cancels on abort', async () => {
    const requests: Array<{ path: string; method?: string | undefined }> = [];
    let call = 0;
    const request = vi.fn<HttpClient['request']>(async (options) => {
      requests.push({ path: options.path, method: options.method });
      call += 1;
      if (call === 1) throw new Error('socket hangup');
      return {
        status: 200,
        headers: {},
        body: {
          path: '/tmp/Recovered',
          workspaceName: 'Recovered',
          copiedTemplates: [],
          rootFiles: ['AGENTS.md'],
        },
      };
    });
    const adapter = createOnboardingAdapter({ request });
    const recovered = await adapter.createWorkspace(
      { workspaceName: 'Recovered', location: '/tmp', templates: [] },
      new AbortController().signal,
    );
    expect(recovered.workspaceName).toBe('Recovered');
    expect(requests[0]).toEqual({ path: '/api/onboarding/workspace', method: 'POST' });
    expect(requests[1]?.path).toMatch(/^\/api\/onboarding\/workspace\/[0-9a-f-]+$/u);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      adapter.createWorkspace(
        { workspaceName: 'Cancelled', location: '/tmp', templates: [] },
        aborted.signal,
      ),
    ).rejects.toMatchObject({ outcome: 'unknown' });
    expect(requests.at(-1)?.method).toBe('DELETE');
  });

  it('maps server refusal codes to OnboardingWorkspaceError outcomes', async () => {
    const codes = [
      ['DESTINATION_EXISTS', 'conflict'],
      ['PRIVATE_OR_NOT_FOUND', 'refused'],
      ['DOWNLOAD_FAILED', 'refused'],
      ['INVALID_ARCHIVE', 'refused'],
      ['UNSUPPORTED_LFS', 'refused'],
      ['UNSUPPORTED_SUBMODULES', 'refused'],
    ] as const;

    for (const [code, outcome] of codes) {
      const request = vi.fn<HttpClient['request']>(async () => ({
        status: code === 'DESTINATION_EXISTS' ? 409 : 400,
        headers: {},
        body: { code, error: 'Failed' },
      }));
      const adapter = createOnboardingAdapter({ request });
      let caught: unknown;
      try {
        await adapter.createWorkspace(
          { workspaceName: 'Fail', location: '/tmp', templates: [] },
          new AbortController().signal,
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(OnboardingWorkspaceError);
      expect((caught as OnboardingWorkspaceError).outcome).toBe(outcome);
    }
  });
});
