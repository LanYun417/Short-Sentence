/**
 * 站点公开配置（/api/client/site）——游客可访问。
 *
 * 由后台「系统管理 → 参数管理」的 `site.*` 内置参数维护，客户端页脚、关于页、
 * 用户协议与隐私政策页据此展示；值为空串表示未设置，前端回落到内置文案或不渲染。
 * 每次实时读库，改完参数立即生效。
 */
import { Controller, Get } from '@nestjs/common';
import { Public } from '../../../common/auth/auth.guard.js';
import { ConfigService } from '../../config/config.service.js';

/** 站点公开配置视图。 */
export interface SitePublicConfig {
  /** 网站备案号（ICP），空串 = 未设置不展示 */
  icp: string;
  /** 公安备案号，空串 = 未设置不展示 */
  policeIcp: string;
  /** 版权信息，空串 = 未设置不展示 */
  copyright: string;
  /** 自定义用户协议正文（纯文本，空行分段），空串 = 用客户端内置协议 */
  termsContent: string;
  /** 自定义隐私政策正文（纯文本，空行分段），空串 = 用客户端内置政策 */
  privacyContent: string;
}

/** 公开下发的 site.* 参数键。 */
const SITE_KEYS = ['site.icp', 'site.policeIcp', 'site.copyright', 'site.termsContent', 'site.privacyContent'] as const;

@Controller('client/site')
export class SiteController {
  constructor(private readonly config: ConfigService) {}

  /** 读取站点公开配置（备案号 / 版权 / 协议正文）。 */
  @Public()
  @Get()
  async get(): Promise<SitePublicConfig> {
    const rows = await Promise.all(SITE_KEYS.map((key) => this.config.getConfigData(key)));
    const values = Object.fromEntries(
      SITE_KEYS.map((key, index) => [key, (rows[index]?.configValue ?? '').trim()]),
    ) as Record<(typeof SITE_KEYS)[number], string>;
    return {
      icp: values['site.icp'],
      policeIcp: values['site.policeIcp'],
      copyright: values['site.copyright'],
      termsContent: values['site.termsContent'],
      privacyContent: values['site.privacyContent'],
    };
  }
}
