import type express from 'express';
import {
  agentPreferencesSchema,
  globalAgentPreferenceUpdateSchema,
  projectAgentPreferenceUpdateSchema,
} from '../../shared/protocols/http/agent-preferences.ts';
import { isAgentAccessMode } from '../agent-contract.ts';
import { readAppConfigStrict, writeAppConfigStrict, type AppConfigFile } from '../app-config.ts';
import { currentWindowId, exactRegisteredFolderRootAsync, getCurrentFolder } from '../folder.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { sendError } from '../http.ts';
import { prewarmOpenCodeForProject } from '../opencode-runtime.ts';

function preferences(config: AppConfigFile) {
  const projects = (config.agentPreferences ?? []).map((entry) => {
    const { accessMode, ...rest } = entry;
    return isAgentAccessMode(accessMode) ? { ...rest, accessMode } : rest;
  });
  // Existing project choices supply defaults until that Agent has a user-wide choice.
  const defaultModels = Object.assign({}, ...projects.map(entry => entry.models), config.lastSelectedModels);
  const defaultEfforts = Object.assign({}, ...projects.map(entry => entry.efforts), config.lastSelectedEfforts);
  const defaultAccessMode = isAgentAccessMode(config.lastSelectedAccessMode)
    ? config.lastSelectedAccessMode
    : 'auto';
  return agentPreferencesSchema.parse({
    // With no user-wide choice yet, inherit an already remembered project choice.
    defaultAgent: config.lastSelectedAgent ?? projects.at(-1)?.agent ?? 'stashbase',
    defaultAccessMode,
    defaultModels,
    defaultEfforts,
    projects,
  });
}

/** Project and user-wide choices share one atomic config write. */
export function mount(app: express.Express): void {
  app.get('/api/agent-preferences', (_req, res) => {
    try {
      res.json(preferences(readAppConfigStrict()));
    } catch (error) { sendError(res, error); }
  });
  app.put('/api/agent-preferences', async (req, res) => {
    try {
      const globalParsed = globalAgentPreferenceUpdateSchema.safeParse(req.body);
      if (globalParsed.success) {
        const config = readAppConfigStrict();
        config.lastSelectedAccessMode = globalParsed.data.defaultAccessMode;
        writeAppConfigStrict(config);
        return res.json(preferences(config));
      }
      const parsed = projectAgentPreferenceUpdateSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ error: 'Invalid project agent choice.' });
      const { agent, effort, model, accessMode } = parsed.data;
      if (!filesystemPath.isAbsolute(parsed.data.scope)) return res.status(400).json({ error: 'Project must be an absolute path.' });
      readAppConfigStrict();
      const scope = await exactRegisteredFolderRootAsync(parsed.data.scope);
      if (!scope) return res.status(404).json({ error: 'Project is no longer registered.' });
      const config = readAppConfigStrict();
      if (!config.recentFolders?.some(folder => filesystemPath.equal(folder.path, scope))) return res.status(404).json({ error: 'Project is no longer registered.' });
      const snapshot = preferences(config);
      const existing = snapshot.projects;
      const selectingAgent = effort === undefined && model === undefined && accessMode === undefined;
      const previous = existing.find(entry => filesystemPath.equal(entry.scope, scope));
      const updated = {
        ...previous,
        scope,
        // Editing an older conversation's model, effort, or mode must not change
        // the Agent explicitly chosen for future chats in this project.
        agent: selectingAgent ? agent : previous?.agent ?? agent,
        ...(model === undefined ? {} : { models: { ...previous?.models, [agent]: model } }),
        ...(effort === undefined ? {} : { efforts: { ...previous?.efforts, [agent]: effort } }),
        ...(accessMode === undefined ? {} : { accessMode }),
      };
      config.agentPreferences = [...existing.filter(entry => !filesystemPath.equal(entry.scope, scope)), updated];
      config.lastSelectedAgent = selectingAgent ? agent : snapshot.defaultAgent;
      config.lastSelectedModels = { ...snapshot.defaultModels, ...(model === undefined ? {} : { [agent]: model }) };
      config.lastSelectedEfforts = { ...snapshot.defaultEfforts, ...(effort === undefined ? {} : { [agent]: effort }) };
      writeAppConfigStrict(config);
      if (selectingAgent && agent === 'stashbase') {
        const currentFolder = getCurrentFolder();
        if (currentFolder && filesystemPath.equal(currentFolder, scope)) {
          void prewarmOpenCodeForProject({ windowId: currentWindowId(), directory: scope });
        }
      }
      res.json(updated);
    } catch (error) { sendError(res, error); }
  });
}
