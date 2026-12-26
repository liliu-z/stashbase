/** Localized Sync controls, statuses and user-facing recovery reasons. */
const zh: Record<string, string> = {
  'Confirm version restore': '确认恢复版本',
  'Reviewed cloud version': '已审核云端版本',
  'Confirm restore': '确认恢复',
  'Cloud Agent access': '云端 Agent 访问',
  'Read synced text files': '读取已同步文本文件',
  'Allow StashBase Agent to read explicitly selected synced text files in this project. Revoke permission at any time.':
    '允许 StashBase Agent 读取此项目中明确选择的已同步文本文件。可随时撤销。',
  'Check permission': '查看权限',
  Allowed: '已授权',
  Revoked: '未授权',
  'Revoke access': '撤销访问',
  'Allow access': '允许访问',
  'Select a synced text file': '选择已同步文本文件',
  'A scoped file reference will be added to the current StashBase Agent draft. Review the message before sending.':
    '将受限文件引用添加到当前 StashBase Agent 草稿。发送前请确认消息。',
  'Add to Agent draft': '添加到 Agent 草稿',
  'Cloud Agent permission is required.': '需要云端 Agent 访问权限。',
  'Select the StashBase Agent in this project first.': '请先在此项目中选择 StashBase Agent。',

  Sync: '同步',
  'Project Sync': '项目同步',
  'Sync settings': '同步设置',
  'Sync actions': '同步操作',
  'Unable to change Sync. Review settings.': '无法更改同步状态，请查看同步设置。',
  'Loading project Sync…': '正在加载项目同步…',
  'Project or account changed. Reopen Sync settings.': '项目或账户已更改，请重新打开同步设置。',
  'Project settings unavailable': '项目设置不可用',
  'Project path': '项目路径',
  'Local only': '仅本地',
  'Back to projects': '返回项目',
  'Review this project before enabling Sync.': '启用同步前请确认该项目。',
  Synced: '已同步',
  Syncing: '同步中',
  Offline: '离线',
  'Waiting for connection': '等待网络恢复',
  Paused: '已暂停',
  'Needs attention': '需要处理',
  'Keep ordinary files on this device and optionally synchronize them with your StashBase account.':
    '在此设备保留普通文件，并可选择同步到 StashBase 账户。',
  'Signed out': '未登录',
  'Sync is enabled separately for each project.': '每个项目可以单独启用同步。',
  'Cloud Sync': '云同步',
  'Files remain available offline. The service can read synced files.':
    '离线时文件仍可使用。服务端可以读取已同步的文件。',
  Preview: '预览',
  'Last checked': '上次检查',
  Refresh: '刷新',
  'Resume Sync': '继续同步',
  'Pause Sync': '暂停同步',
  'Local changes remain editable.': '本地文件仍可编辑。',
  Resume: '继续',
  Pause: '暂停',
  'Disconnect this device': '解除此设备的连接',
  'Keep local files. Pending snapshots remain available for local recovery.':
    '保留本地文件，待处理快照仍可在本地恢复。',
  Disconnect: '解除连接',
  'Saved recovery files': '已保存的恢复文件',
  'pending snapshots retained': '个待处理快照已保留',
  'Recover copies into this local project before connecting again.':
    '重新连接之前，将副本恢复至此本地项目。',
  'Recover local copies': '恢复本地副本',
  'Review before enabling': '启用前确认',
  'eligible files': '个可同步文件',
  'Cloud storage': '云存储',
  of: '/',
  used: '已使用',
  'File policy': '文件规则',
  'AGENTS.md and CLAUDE.md are included. Hidden files, credentials, build folders, placeholders and files over 50 MB are excluded or skipped. The service can read synced files.':
    '包含 AGENTS.md 和 CLAUDE.md。隐藏文件、凭据、构建目录、占位文件及大于 50 MB 的文件会被排除或跳过。服务端可以读取已同步的文件。',
  'skipped or excluded entries': '项已跳过或排除',
  'Choose cloud project': '选择云项目',
  'Cloud project': '云项目',
  'Create a new cloud project': '创建新的云项目',
  'Project name': '项目名称',
  'Enable Sync': '启用同步',
  Usage: '使用量',
  'Check usage': '查看使用量',
  'Delete cloud project': '删除云项目',
  'Pause this device first. Cloud deletion retires the shared project and its history. Local files stay on each device.':
    '请先暂停此设备的同步。删除云项目会移除共享项目及其历史，各设备的本地文件仍保留。',
  'Delete this shared cloud project?': '删除此共享云项目？',
  'This affects every linked device.': '这将影响所有已连接的设备。',
  Cancel: '取消',
  'Confirm deletion': '确认删除',
  'Skipped and excluded files': '跳过及排除的文件',
  'Review deletions': '确认删除',
  'files will be removed from other devices': '个文件将从其他设备移除',
  'Review the complete set before confirming.': '确认前请检查完整文件列表。',
  'Confirm these deletions': '确认这些删除',
  'Review local-only files': '检查仅本地文件',
  'Recovery upload': '恢复上传',
  'These files do not have a cloud baseline.': '这些文件还没有云端基准。',
  'Accept reviewed files': '确认已检查的文件',
  '30-day history': '30 天历史版本',
  'Deleted files': '已删除文件',
  'Browse retained deleted files even on a newly linked device.':
    '即使是新连接的设备，也可浏览保留的已删除文件。',
  Browse: '浏览',
  'File versions': '文件版本',
  'Project-relative file path': '项目内相对路径',
  Deleted: '已删除',
  Versions: '版本',
  Restore: '恢复',
  'More history': '更多历史',
  'Next page': '下一页',
  'A newer version exists': '存在更新版本',
  'Restore the selected version as a separate copy.': '将所选版本恢复为独立副本。',
  'Restore copy': '恢复副本',
  'Review the files selected for deletion.': '请检查选中的待删除文件。',
  'Save or close the open draft to continue.': '请保存或关闭打开的草稿后继续。',
  'Review the conflict copies in the project.': '请检查项目中的冲突副本。',
  'Storage quota reached. Reduce the files or free cloud storage.':
    '云存储配额已满。请减少文件或释放云存储。',
  'Review the skipped or unavailable files.': '请检查跳过或无法访问的文件。',
  'Review local-only files before uploading again.': '重新上传前请检查仅本地文件。',
  'Sign in to continue Sync.': '请登录后继续同步。',
  'Sign in to the original account or disconnect this project.': '请登录原账户或解除此项目的连接。',
  'The cloud project is unavailable. Disconnect to keep the local project.':
    '云项目不可用。可以解除连接并保留本地项目。',
  'Native Trash failed. Retry after checking file permissions.':
    '移到废纸篓失败。检查文件权限后重试。',
  'The account or project changed. Review the new project first.':
    '账户或项目已变更。请先检查新项目。',
  'A newer cloud version exists.': '云端存在更新版本。',
  'The operation could not finish. Refresh or review the project.':
    '操作未完成。请刷新或检查项目。',
  'Check the project and try again.': '请检查项目后重试。',
  'Sync failed.': '同步失败。',
  excluded: '已排除',
  nonportable: '不兼容的路径',
  placeholder: '占位文件',
  special: '特殊文件',
  unavailable: '不可访问',
  oversized: '超过大小限制',
  'moved-skipped': '文件已移到跳过的路径，请将其移回可同步的位置。',
  staging: '暂存失败',
};
export function syncText(value: string): string {
  const english =
    value === 'moved-skipped'
      ? 'Moved to a skipped path. Move the file back to a syncable location.'
      : value;
  return navigator.language.toLowerCase().startsWith('zh') ? (zh[value] ?? english) : english;
}

const statusLabels: Record<string, string> = {
  synced: 'Synced',
  syncing: 'Syncing',
  offline: 'Offline',
  paused: 'Paused',
  'needs-attention': 'Needs attention',
};
const reasons: Record<string, string> = {
  'bulk-delete': 'Review the files selected for deletion.',
  'dirty-editor': 'Save or close the open draft to continue.',
  'conflict-copy': 'Review the conflict copies in the project.',
  quota: 'Storage quota reached. Reduce the files or free cloud storage.',
  'local-review': 'Review the skipped or unavailable files.',
  recovery: 'Review local-only files before uploading again.',
  auth: 'Sign in to continue Sync.',
  'account-changed': 'Sign in to the original account or disconnect this project.',
  'project-unavailable': 'The cloud project is unavailable. Disconnect to keep the local project.',
  'trash-failed': 'Native Trash failed. Retry after checking file permissions.',
  sync_agent_access_denied: 'Cloud Agent permission is required.',
  'select-agent': 'Select the StashBase Agent in this project first.',
  'scope-changed': 'The account or project changed. Review the new project first.',
  sync_conflict: 'A newer cloud version exists.',
  'local-error': 'The operation could not finish. Refresh or review the project.',
};
export const syncStatusLabel = (status: string) => syncText(statusLabels[status] ?? status);
export const syncReason = (reason?: string, includeUnknown = false) =>
  reason
    ? reasons[reason]
      ? syncText(reasons[reason] ?? '')
      : includeUnknown
        ? syncText('Check the project and try again.') + ' (' + reason + ')'
        : undefined
    : undefined;
