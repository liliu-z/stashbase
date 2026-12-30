/** Localized Publish controls, review notices, and error reasons. */
import type { PublishQuotaDimension } from '@/features/publish/application/ports';

const zh: Record<string, string> = {
  Publish: '发布',
  Published: '已发布',
  'Private preview': '私有预览',
  'A newer snapshot was published elsewhere. Updating will replace it with the files on this device.':
    '其他设备已发布新版本。继续更新将用本机文件替换该版本。',
  'Publish update': '发布更新',
  'Publish now': '立即发布',
  Publishing: '正在发布',
  'Publishing…': '发布中…',
  'Unpublished changes': '有未发布的更改',
  Unpublish: '取消发布',
  'Confirm unpublish': '确认取消发布',
  'Copy link': '复制链接',
  Copied: '已复制',
  'Open in browser': '在浏览器中打开',
  'Manage published': '管理已发布页面',
  'Published pages': '已发布页面',
  'Anyone with the public link can view and download a snapshot. Private previews stay private when updated.':
    '任何持有公开链接的人都可以查看和下载快照。私有预览更新后仍仅本人可见。',
  'Anyone with the link can view and download this snapshot.':
    '任何持有链接的人都能查看并下载此快照。',
  'Only visible to your signed-in account.': '仅当前登录账号可见，不对外公开。',
  'Preview link unavailable. Refresh to fetch the updated link.':
    '旧版占位链接不可打开，请刷新以获取最新预览链接。',
  'The private preview will be removed. Local files stay untouched.':
    '私有预览将被移除，本地文件不受影响。',
  'Sign in to publish': '登录后即可发布',
  'Sign in to share a read-only link for this project.': '登录账户以发布此项目的只读链接。',
  'Sign in': '去登录',
  'Unsaved drafts': '有未保存的草稿',
  'Save open drafts before publishing.': '发布前请先保存打开的草稿。',
  'Save and continue': '保存并继续',
  'Review and publish': '发布',
  'Review update': '发布更新',
  'Excludes Sync recovery and conflict copies, known credentials, files over 50 MB and hidden files except .shortcuts.json at the project root or one level below.':
    '已排除同步恢复和冲突副本、可识别的凭据、超过 50 MB 的文件及隐藏文件，根目录和一级子目录下的 .shortcuts.json 除外。',
  'Plan limit reached': '已达到方案限额',
  'Affected limit unknown': '无法确定超出哪项限额',
  Upgrade: '升级',
  Cancel: '取消',
  'Preparing…': '准备中…',
  'Scanning files…': '正在扫描文件…',
  'Uploading…': '上传中…',
  'The public link will stop working. Local files stay untouched.':
    '公开链接将立即失效，本地文件不受影响。',
  'Unpublishing immediately disables the public link. Your local project files remain untouched.':
    '取消发布后公开链接将立即失效，其他人将无法再访问。您的本地项目文件不受任何影响。',
  'Checking published pages…': '正在检查已发布页面…',
  'Unable to load published pages. Try again online.': '无法加载已发布页面，请联网重试。',
  'No published pages yet': '暂无已发布页面',
  'No local folder': '无关联本地文件夹',
  Refresh: '刷新',
  'Account storage': '账户存储空间',
  Publications: '发布数量',
  Projects: '项目数',
  Files: '文件数',
  Storage: '存储空间',
  files: '个文件',
  added: '新增',
  modified: '修改',
  removed: '移除',
  unchanged: '未变',
  excluded: '已排除',
  nonportable: '不兼容的路径',
  placeholder: '占位文件',
  special: '特殊文件',
  unavailable: '不可访问',
  oversized: '超过大小限制',
  'duplicate-path': '路径冲突',
  'Sign in to continue publishing.': '请登录后继续发布。',
  'This folder has no eligible files to publish.': '此文件夹中没有可发布的文件。',
  'A publish operation is already running for this project.': '此项目已有正在进行的发布任务。',
  'Files changed after review. Review the folder again before publishing.':
    '审核后文件内容发生变化，请重新审核后再发布。',
  'The review expired. Review the folder again before publishing.':
    '审核已过期，请重新审核后再发布。',
  'Publish cancelled. Any previously live version remains unchanged.':
    '发布已取消，原有的线上版本保持不变。',
  'Publish quota reached. Review your published pages or upgrade your plan.':
    '发布配额已满，请管理已发布页面或升级方案。',
  'A newer version was published elsewhere. Review and publish again.':
    '其他设备已发布更新的版本，请重新核对后再发布。',
  'This publish request conflicted with an earlier attempt. Review and try again.':
    '发布请求与之前的操作冲突，请重新核对后再试。',
  'Some uploaded files expired before publishing finished. Try again.':
    '部分已上传的文件已过期，请重试。',
  'Too many publish requests. Wait a moment and try again.': '发布请求过于频繁，请稍后再试。',
  'The project or account changed. Reopen Publish and try again.':
    '项目或账户已变更，请重新打开后再试。',
  'Could not reach the publish service. Check your connection and try again.':
    '无法连接发布服务，请检查网络后重试。',
  'Publish service is not available on the server yet.': '服务端尚未开启发布服务。',
  'This account does not have Publish preview access yet.': '当前账号尚未开通发布预览权限。',
  'Please update StashBase before publishing.': '请更新 StashBase 客户端后再发布。',
  'This project has too many files or metadata to publish in one request.':
    '项目文件数量过多，超出单次发布请求上限。',
  'This publication was already removed or is no longer available.': '该发布页面已下线或不再存在。',
  'Some files in this project could not be accepted by the publish service.':
    '部分文件路径不符合服务端发布规则，请检查后重试。',
  'Uploading files to cloud storage failed. Try again.': '文件上传到云存储失败，请重试。',
  'Publish could not finish. Try again.': '发布未能完成，请重试。',
};

export function publishText(value: string): string {
  return navigator.language.toLowerCase().startsWith('zh') ? (zh[value] ?? value) : value;
}

/** Owner-only pilot preview URLs (`https://stashbase.ai/account/preview/#pilot-<32hex>`). */
export function isPrivatePreviewUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname === 'stashbase.ai' &&
      parsed.pathname === '/account/preview/' &&
      /^#pilot-[a-f0-9]{32}$/u.test(parsed.hash)
    );
  } catch {
    return false;
  }
}

/** Legacy unopenable placeholder URLs from early pilot builds. */
export function isPlaceholderPublishUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).hostname === 'publish.invalid';
  } catch {
    return false;
  }
}

const reasons: Record<string, string> = {
  auth: 'Sign in to continue publishing.',
  'empty-project': 'This folder has no eligible files to publish.',
  'publish-in-progress': 'A publish operation is already running for this project.',
  'source-changed': 'Files changed after review. Review the folder again before publishing.',
  'preview-expired': 'The review expired. Review the folder again before publishing.',
  cancelled: 'Publish cancelled. Any previously live version remains unchanged.',
  publish_quota_exceeded:
    'Publish quota reached. Review your published pages or upgrade your plan.',
  publish_precondition_failed: 'A newer version was published elsewhere. Review and publish again.',
  idempotency_conflict:
    'This publish request conflicted with an earlier attempt. Review and try again.',
  publish_blob_missing: 'Some uploaded files expired before publishing finished. Try again.',
  rate_limited: 'Too many publish requests. Wait a moment and try again.',
  'scope-changed': 'The project or account changed. Reopen Publish and try again.',
  offline: 'Could not reach the publish service. Check your connection and try again.',
  'service-unavailable': 'Publish service is not available on the server yet.',
  service_unavailable: 'Publish service is not available on the server yet.',
  publish_access_denied: 'This account does not have Publish preview access yet.',
  client_upgrade_required: 'Please update StashBase before publishing.',
  upgrade_required: 'Please update StashBase before publishing.',
  content_too_large: 'This project has too many files or metadata to publish in one request.',
  publish_not_found: 'This publication was already removed or is no longer available.',
  invalid_request: 'Some files in this project could not be accepted by the publish service.',
  'upload-failed': 'Uploading files to cloud storage failed. Try again.',
  'link-expired': 'Some uploaded files expired before publishing finished. Try again.',
  'local-error': 'Publish could not finish. Try again.',
};

export function publishReason(code?: string): string {
  if (!code) return publishText('Publish could not finish. Try again.');
  return publishText(reasons[code] ?? 'Publish could not finish. Try again.');
}

export function publishBytes(value: number | string): string {
  const bytes = typeof value === 'string' ? Number(value) : value;
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

const quotaLabels: Record<PublishQuotaDimension, string> = {
  publications: 'Publications',
  projects: 'Projects',
  files: 'Files',
  bytes: 'Storage',
};

export function publishQuotaDimensions(
  dimensions?: readonly PublishQuotaDimension[],
): string | undefined {
  if (!dimensions?.length) return undefined;
  return dimensions.map((item) => publishText(quotaLabels[item])).join(' · ');
}
