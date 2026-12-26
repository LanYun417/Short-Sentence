/**
 * 站点公开配置（/client/site）：备案号 / 版权 / 自定义协议正文。
 *
 * 与 Web `useSiteFiling`、Android `SiteConfig` 同口径，@Public 免登录。
 * 协议正文以纯文本维护、空行分段；这里转成小程序法务页的 sections 结构，
 * 让后台自定义正文能直接复用现有 WXML 模板，无需改版式。
 */
import { tryRequest } from '../utils/request';

/** 站点公开配置。 */
export interface SitePublicConfig {
  icp: string;
  policeIcp: string;
  copyright: string;
  termsContent: string;
  privacyContent: string;
}

/** 法务页的一个章节（terms/privacy 共用 WXML 模板）。 */
export interface LegalSection {
  title: string;
  paragraphs: string[];
  bullets: string[];
}

/** 空配置（失败时回落：各端展示内置文案 / 不渲染）。 */
const EMPTY: SitePublicConfig = {
  icp: '',
  policeIcp: '',
  copyright: '',
  termsContent: '',
  privacyContent: '',
};

/** 拉取站点公开信息；失败静默返回空配置。 */
export async function fetchSiteConfig(): Promise<SitePublicConfig> {
  const data = await tryRequest<SitePublicConfig>('/client/site', { auth: false });
  if (!data) {
    return { ...EMPTY };
  }
  return {
    icp: typeof data.icp === 'string' ? data.icp : '',
    policeIcp: typeof data.policeIcp === 'string' ? data.policeIcp : '',
    copyright: typeof data.copyright === 'string' ? data.copyright : '',
    termsContent: typeof data.termsContent === 'string' ? data.termsContent : '',
    privacyContent: typeof data.privacyContent === 'string' ? data.privacyContent : '',
  };
}

/** 把后台纯文本正文按空行分段，转成单个无标题章节（段落由 WXML 逐条渲染）。 */
export function contentToSections(content: string): LegalSection[] {
  const paragraphs = content
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);
  return [{ title: '', paragraphs, bullets: [] }];
}
