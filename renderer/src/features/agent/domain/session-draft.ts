/** Composer state transitions: draft text, context, skills, model catalog, and
 *  guarded restoration of a send's cleared snapshot while preparing. */
import { supportedEffort } from './model-choice';
import { agentSkills, skillCatalogOf } from './session-selectors';
import type { AgentSessionAction, AgentSessionState } from './session-state';

type ComposerAction = Extract<
  AgentSessionAction,
  {
    kind:
      | 'clear-draft-for-send'
      | 'restore-preparing-draft'
      | 'set-draft'
      | 'set-context'
      | 'set-context-issue'
      | 'set-skill'
      | 'skills'
      | 'models';
  }
>;

/** Puts a send's cleared snapshot back only while the composer is still empty,
 *  so a reader who has typed something newer never has it overwritten. */
export function restorePreparingDraft(
  state: AgentSessionState,
): Pick<AgentSessionState, 'preparingDraft' | 'draft' | 'context' | 'skill'> {
  const snapshot = state.preparingDraft;
  if (!snapshot || state.draft !== '' || state.context.length > 0 || state.skill !== null) {
    return {
      preparingDraft: null,
      draft: state.draft,
      context: state.context,
      skill: state.skill,
    };
  }
  return {
    preparingDraft: null,
    draft: snapshot.text,
    context: snapshot.context,
    skill: snapshot.skill,
  };
}

export function transitionComposer(
  state: AgentSessionState,
  action: ComposerAction,
): AgentSessionState {
  switch (action.kind) {
    case 'clear-draft-for-send':
      return {
        ...state,
        delivery: 'preparing',
        preparingPrompt: action.prompt,
        preparingDraft: action.draft,
        context: [],
        contextIssue: null,
        draft: '',
        skill: null,
      };
    case 'restore-preparing-draft':
      return state.preparingDraft ? { ...state, ...restorePreparingDraft(state) } : state;
    case 'set-draft':
      return { ...state, contextIssue: null, draft: action.draft };
    case 'set-context':
      return { ...state, context: action.context, contextIssue: null };
    case 'set-context-issue':
      return { ...state, contextIssue: action.message };
    case 'set-skill':
      return {
        ...state,
        skill:
          action.skill && agentSkills(state.skillCatalog).some((skill) => skill.id === action.skill)
            ? action.skill
            : null,
      };
    case 'skills': {
      const catalogIds = new Set(action.skills.map((skill) => skill.id));
      return {
        ...state,
        skill: state.skill && !catalogIds.has(state.skill) ? null : state.skill,
        skillCatalog: skillCatalogOf(action),
      };
    }
    case 'models': {
      const catalogIds = new Set(action.models.map((model) => model.id));
      const unavailable = state.model !== null && !catalogIds.has(state.model);
      const fallback = action.fallback || (state.agent !== 'codex' && unavailable);
      const next = {
        ...state,
        activeModel: action.activeModel ?? state.activeModel,
        models: action.models,
        model: fallback ? null : state.model,
      };
      const effort = state.effort ?? action.effort ?? null;
      return { ...next, effort: state.agent === 'codex' ? effort : supportedEffort(next, effort) };
    }
  }
}
