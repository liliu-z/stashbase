/** Localized Cloud Sync controls, statuses and user-facing recovery reasons. */
const zh: Record<string, string> = {
  'Download only': '仅下载',
  'Retrieve files': '取回文件',
  'Cloud files download to this folder. Local edits stay here. To upload after access returns, disconnect and review a new connection.':
    '云端文件会下载到此目录，本地修改不会上传。恢复权限后，如需上传，请断开连接并重新审核关联。',
  'Sync storage': '同步用量',
  'Publish storage': '发布用量',
  'Storage unknown': '存储用量未知',
  Remaining: '剩余',
  'Near limit': '即将用尽',
  'At limit': '已达上限',
  'Over limit': '超出上限',
  'Over the plan limit. Cloud files stay readable. Reduce usage or upgrade before adding more.':
    '已超出套餐上限。仍可读取云端文件，请先减少用量或升级套餐。',
  'Sync and Publish share storage. Disconnecting, clearing downloads or stopping sharing frees no space. Review cloud removal or retire a publication to free space.':
    '同步和发布共享存储空间。断开连接、清理下载或停止分享不会释放空间。请审核后移除云端项目或撤下发布内容。',
  'Read-only access. You can retrieve cloud files. Local changes stay on this device.':
    '当前为只读权限，仍可取回云端文件。本地修改会保留在此设备上。',
  'Sync access is restricted. Keep your local files and check account usage or contact support.':
    '同步权限受限。请保留本地文件，查看账户用量或联系支持。',
  'After the refused transfer': '本次传输预计用量',
  'Check account usage, reduce pending additions or upgrade, then retry.':
    '请查看账户用量，减少待上传内容或升级套餐，再重试。',
  'Sync diagnostics': '同步诊断',
  'Copy diagnostics': '复制诊断信息',
  Copied: '已复制',
  'Status, version, counts and times only.': '仅包含状态、版本、计数和时间。',
  'Sync is offline. Try again when connected.': '同步已离线，请联网后重试。',
  'Review local sharing exposure before continuing.': '请先审核本地分享范围，再继续操作。',
  'The reviewed local changes changed. Review the folder again before continuing.':
    '已审核的本地修改发生变化，请重新审核文件夹后继续。',
  'Checking local sharing scope…': '正在检查本地分享范围…',
  'Unable to check local sharing scope. Retry before continuing.':
    '无法检查本地分享范围，请重试后继续。',
  'Local sharing scope is unknown. More files may become visible when this device syncs.':
    '本地分享范围未知。此设备同步时，可能有更多文件对读者可见。',
  'Update requested. Review the current cloud files again after synchronization.':
    '已请求更新。同步完成后请重新审核当前云端文件。',
  'Review the current cloud files again after synchronization.':
    '同步完成后请重新审核当前云端文件。',

  'Sync project files across your devices and manage access.':
    '在设备之间同步项目文件并管理访问权限。',
  'Review the current cloud files again before sharing.': '分享前请重新审核当前云端文件。',

  'potentially visible local files': '个可能公开的本地文件',
  'Sample of eligible local files. Other changes may sync later.':
    '符合条件的本地文件示例。其他修改可能稍后同步。',
  'The existing project may already be shared with readers.': '现有项目可能已经向读者分享。',
  'New cloud projects start private.': '新云端项目默认为私密。',
  'AGENTS.md and CLAUDE.md are included. Hidden paths, credentials, build folders, nested projects, links, placeholders and files over 50 MB are excluded or skipped. The service can read synced files.':
    '包含 AGENTS.md 和 CLAUDE.md。隐藏路径、凭据、构建目录、嵌套项目、链接、占位文件以及超过 50 MB 的文件会被排除或跳过。服务端可以读取已同步的文件。',

  'Review from first page': '从第一页重新审核',
  Page: '页码',
  'Eligible Markdown and text files up to 1 MB are shared. Review confidential content and use a dedicated project for public files.':
    '分享范围包括符合条件且不超过 1 MB 的 Markdown 和文本文件。请审核机密内容，并将公开文件放入专用项目。',

  Share: '分享',
  'Share knowledge base': '分享知识库',
  'Manage link': '管理链接',
  'Anyone with the link · View only': '任何获得链接的人 · 仅查看',
  Private: '私密',
  'Sharing controls unavailable': '分享管理暂不可用',
  'Sharing status unknown': '分享状态未知',
  'Checking sharing…': '正在检查分享状态…',
  'Last known state': '上次已知状态',
  'Public reader service paused': '公开阅读服务已暂停',
  'Public access suspended for this project': '此项目的公开访问已暂停',
  'Public requests temporarily limited': '公开访问暂时受到限流',
  'Daily public transfer limit reached': '已达每日公开传输限额',
  'Your plan does not allow a new link.': '当前订阅方案不允许创建新链接。',
  'Link creation is currently disabled.': '目前无法创建链接。',
  'Link creation is suspended for this project.': '此项目已暂停创建链接。',
  'Anyone with the link can read this knowledge base. New files and edits from every connected device will be visible once they sync, including files saved by tools.':
    '任何获得链接的人都可以阅读这个知识库。所有连接设备中的新文件和修改（包括工具保存的文件）同步后都将公开。',
  'Review files and create link': '审核文件并创建链接',
  'Create link': '创建链接',
  'Copy library link': '复制知识库链接',
  'Library link copied.': '已复制知识库链接。',
  'Replace link': '替换链接',
  'Confirm replacement': '确认替换',
  'Replacing this link breaks all previous links.': '替换链接后，所有旧链接都会失效。',
  'Stop sharing': '停止分享',
  'Confirm Stop sharing': '确认停止分享',
  'Cancel pending sharing': '取消待处理的分享',
  'Stop sharing first': '先停止分享',
  'Confirm Stop': '确认停止',
  'Existing links will stop working. Content already copied by readers cannot be recalled.':
    '已有链接将失效，但无法收回读者已复制的内容。',
  'Recheck sharing': '重新检查分享状态',
  'Sharing result uncertain. Recheck before trying again.': '分享结果不确定，请重新检查后再试。',
  'Sharing may still be active.': '分享可能仍处于启用状态。',
  'Sharing changed. Review the current status and confirm again.':
    '分享状态已改变，请审核当前状态并重新确认。',
  'Sharing changed. Review the current status before copying.':
    '分享状态已改变，请审核当前状态后再复制。',
  'The reviewed files or sharing changed. Review again.':
    '已审核的文件或分享状态发生改变，请重新审核。',
  'Unable to manage sharing. Check the current status and try again.':
    '无法管理分享，请检查当前状态后重试。',
  'Unable to copy the link. Recheck the status and try again.':
    '无法复制链接，请重新检查状态后重试。',
  'Unable to open the reviewed cloud original. Review again.':
    '无法打开已审核的云端原件，请重新审核。',
  'Link ready. Copy it to share your knowledge base.': '链接已准备好，复制即可分享知识库。',
  'Current committed cloud files. Other devices may have unsynced changes.':
    '当前已同步至云端的文件。其他设备可能存在未同步的修改。',
  'Other devices may have unsynced changes.': '其他设备可能存在未同步的修改。',
  'Check the connected folder for pending local edits.': '请检查已连接文件夹中的待同步修改。',
  'This device may have unsynced or conflicting changes.': '此设备可能存在未同步或冲突的修改。',
  'Review files': '审核文件',
  'Review exclusions': '审核排除项',
  folders: '个文件夹',
  'Open cloud original': '打开云端原件',
  'Cloud original text unavailable': '云端原件的文本无法读取',
  'Close preview': '关闭预览',
  'No eligible cloud files to share.': '没有符合分享条件的云端文件。',
  'Update now and review again': '立即更新并重新审核',
  'Account public transfer': '账户公开传输用量',
  Reserved: '已预留',
  'Resets (UTC)': '重置时间 (UTC)',
  'share exclusion sync_path': '不符合同步路径规则',
  'share exclusion instruction': '指令文件',
  'share exclusion recovery': '恢复副本',
  'share exclusion format': '不支持的格式',
  'share exclusion size': '超过大小限制',
  'Pending local changes': '本地待同步修改',
  'pending changes': '项待同步修改',
  'Review sharing exposure': '审核公开范围',
  'Eligible local changes may become visible to anyone with the link when this device syncs.':
    '此设备同步时，符合条件的本地修改可能向任何获得链接的人公开。',
  'Eligible reviewed files may become visible to anyone with the link when uploaded.':
    '符合条件的已审核文件上传后可能向任何获得链接的人公开。',
  'Restoring an eligible original may make that version visible to anyone with the link. Generated recovery copies are excluded.':
    '恢复符合条件的原件时，该版本可能向任何获得链接的人公开。自动生成的恢复副本将被排除。',
  'Remove from Cloud immediately denies new reader requests for any active sharing link.':
    '从云端移除后，所有当前有效的分享链接将立即拒绝新的读者请求。',
  'This sharing format scope requires an updated app.': '此分享文件格式范围要求升级应用。',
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

  Account: '账户',
  'Account usage': '账户用量',
  'Affected limit unknown': '无法确定哪项超出限额',
  'After connecting': '连接后',
  'After enabling Sync': '启用同步后',
  After: '预计',
  Current: '当前',
  Limit: '限额',
  'All current cloud originals were verified locally.': '所有当前云端原件均已在本地验证。',
  'An existing project uses no additional project slot. Net file and storage changes will be checked during synchronization.':
    '连接现有项目不会占用额外项目名额。同步时会检查文件及存储用量的净变化。',
  'Back to project': '返回项目',
  'Back to synced projects': '返回已同步项目',
  'Changes on your phone will update files in this folder. Local changes will also update synced files.':
    '手机上的修改将更新此文件夹中的文件，本地修改也将更新已同步的文件。',
  'Checking synced projects…': '正在检查已同步项目…',
  'Choose a registered local project to review the connection.': '选择已注册的本地项目以检查连接。',
  'Confirm removal': '确认移除',
  'Confirm reviewed scope': '确认已审核的范围',
  'Connect existing project': '连接现有项目',
  'Connect folder': '连接文件夹',
  Connect: '连接',
  Connected: '已连接',
  'Coverage is unknown. Some originals may only exist in the cloud.':
    '本地覆盖情况未知，部分原件可能仅存在于云端。',
  'Creation time unknown': '创建时间未知',
  'Disconnect this folder': '断开此文件夹的连接',
  'Eligible files': '符合条件的文件',
  'File count unknown': '文件数量未知',
  'First transfer': '首次传输',
  'I reviewed the account projects and am choosing a new cloud project or connection.':
    '我已检查账户中的项目，并明确选择新的云端项目或连接。',
  'I understand I will lose cloud access to originals that may not be saved elsewhere.':
    '我了解可能失去尚未在其他位置保存的原件的云端访问权限。',
  'Live files': '现有文件',
  'Local originals': '本地原件',
  Manage: '管理',
  'Manage synced projects': '管理已同步项目',
  'No connected folder': '无已连接文件夹',
  'No synced projects': '暂无已同步项目',
  'Pause on this device': '在此设备暂停',
  'Plan limit reached': '已达到方案限额',
  'Pause and review removal': '暂停并审核移除',
  'Review pauses this folder, and it stays paused if you cancel or the review fails. You can resume at any time.':
    '审核会暂停此文件夹。即使取消或审核失败，文件夹也将保持暂停。您可以随时恢复。',
  'Review this folder and synced projects before retrying.': '重试前请审核此文件夹和已同步项目。',
  'Previous setup needs review': '上次云端创建需要审核',
  'Projected usage unknown': '预计用量未知',
  'Synced projects': '已同步项目',
  'Synced projects use account capacity even when paused or disconnected.':
    '已同步项目即使暂停或断开连接也仍占用账户容量。',
  'Register a local project in Welcome first, then return to connect it.':
    '请先在欢迎页注册本地项目，然后返回连接。',
  'Resume on this device': '在此设备恢复',
  'Review pending work': '审核待处理工作',
  Retry: '重试',
  'Review cloud removal': '审核云端移除',
  'Review and enable Sync': '审核并启用同步',
  'Review and remove the cloud project on all devices, while keeping local files.':
    '审核并从所有设备移除云端项目，同时保留本地文件。',
  'Review connection': '审核连接',
  'Select a local project': '选择本地项目',
  'Selected project unavailable': '所选项目不可用',
  'Select a cloud project': '选择云端项目',
  Storage: '存储空间',
  'The project must be reviewed again if local coverage or cloud contents change.':
    '本地覆盖情况或云端内容变化后必须重新审核项目。',
  'Try again after': '重试时间',
  'Two-way changes': '双向更新',
  'Unable to check synced projects. Try again online.': '无法检查已同步项目，请联网重试。',
  Unknown: '未知',
  'Remove from Cloud': '从云端移除',
  'Removing from Cloud ends access on all devices and through linked Chat projects. Local files, pending edits and Chat history remain. Previously issued private signed file URLs may last up to 15 minutes.':
    '从云端移除后，所有设备及关联聊天项目均无法访问云端文件。本地文件、待处理编辑和聊天记录仍保留。已签发的私有文件签名链接可能继续有效最多 15 分钟。',
  'Update now': '立即更新',
  Upgrade: '升级',
  'cloud files are missing or unverified locally.': '个云端文件在本地缺失或未经验证。',
  files: '个文件',
  'A cloud project was identified. Connect to that exact project.':
    '已识别一个云端项目，请连接到该确切项目。',
  'Retry the same reviewed cloud setup to recover its result.':
    '重试同一次已审核的云端创建以恢复其结果。',
  'The previous result could not be verified. Inspect synced projects before choosing a new action.':
    '无法验证上次创建结果。请检查已同步项目，再选择新的操作。',
  'Retry setup': '重试创建',
  'Sync first': '先同步',
  'Project or account changed. Reopen Cloud Sync.': '项目或账户已更改，请重新打开云同步设置。',
  'Loading project settings…': '正在加载项目设置…',
  'Transfer temporarily limited. Pending work will resume when available.':
    '传输暂时受限，待处理工作将在限额恢复后继续。',
  'The reviewed project changed. Review its latest files and local coverage before removing it from Cloud.':
    '已审核的项目发生变化。从云端移除前请重新审核最新文件及本地覆盖情况。',
  'Cloud Sync quota reached. Review account usage.': '云同步配额已满，请查看账户用量。',
  'Cloud project creation needs review. Review this folder and synced projects again.':
    '云端项目的创建需要审核，请重新审核此文件夹及已同步项目。',
  'The reviewed project changed. Review the folder again before continuing.':
    '已审核的项目发生变化，请重新审核此文件夹后继续。',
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
  quota: 'Cloud Sync quota reached. Review account usage.',
  sync_quota_exceeded: 'Cloud Sync quota reached. Review account usage.',
  throttled: 'Transfer temporarily limited. Pending work will resume when available.',
  sync_precondition_failed:
    'The reviewed project changed. Review its latest files and local coverage before removing it from Cloud.',
  share_precondition_failed: 'Sharing changed. Review the current status and confirm again.',
  transfer_review_required: 'Review local sharing exposure before continuing.',
  transfer_review_changed:
    'The reviewed local changes changed. Review the folder again before continuing.',
  'preview-expired': 'The reviewed project changed. Review the folder again before continuing.',
  'publication-review-required':
    'Cloud project creation needs review. Review this folder and synced projects again.',
  'local-review': 'Review the skipped or unavailable files.',
  recovery: 'Review local-only files before uploading again.',
  auth: 'Sign in to continue Sync.',
  auth_required: 'Sign in to continue Sync.',
  offline: 'Sync is offline. Try again when connected.',
  'retrieve-only':
    'Cloud files download to this folder. Local edits stay here. To upload after access returns, disconnect and review a new connection.',
  sync_access_denied:
    'Sync access is restricted. Keep your local files and check account usage or contact support.',
  'account-changed': 'Sign in to the original account or disconnect this project.',
  sync_project_not_found: 'The cloud project is unavailable. Disconnect to keep the local project.',
  'project-unavailable': 'The cloud project is unavailable. Disconnect to keep the local project.',
  'trash-failed': 'Native Trash failed. Retry after checking file permissions.',
  sync_agent_access_denied: 'Cloud Agent permission is required.',
  'select-agent': 'Select the StashBase Agent in this project first.',
  'scope-changed': 'The account or project changed. Review the new project first.',
  sync_conflict: 'A newer cloud version exists.',
  'local-error': 'The operation could not finish. Refresh or review the project.',
};
export const diagnosticReason = (reason?: string) =>
  reason && Object.hasOwn(reasons, reason) ? reason : undefined;
export const syncStatusLabel = (status: string) => syncText(statusLabels[status] ?? status);
export const syncReason = (reason?: string, includeUnknown = false) =>
  reason
    ? diagnosticReason(reason)
      ? syncText(reasons[reason] ?? '')
      : includeUnknown
        ? syncText('Check the project and try again.')
        : undefined
    : undefined;
