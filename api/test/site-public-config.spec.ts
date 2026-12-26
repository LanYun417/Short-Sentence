/**
 * 站点公开配置（/api/client/site）单测：备案号 / 版权 / 协议正文一并下发。
 *
 * 守住两条口径：
 * 1. 五个 site.* 参数都从 sys_config 实时读取并下发（后台改完即生效）；
 * 2. 参数缺失或为空白时回落空串，客户端据此不渲染或展示内置文案，不至于 500。
 */
import { describe, expect, it, vi } from 'vitest';
import { SiteController } from '../src/modules/client/site/site.controller.js';
import type { ConfigService } from '../src/modules/config/config.service.js';

function makeController(values: Record<string, string | null>) {
  const config = {
    getConfigData: vi.fn(async (key: string) =>
      values[key] === undefined || values[key] === null ? null : { configKey: key, configValue: values[key] as string },
    ),
  } as unknown as ConfigService;
  return { controller: new SiteController(config), config };
}

describe('SiteController.get 站点公开配置', () => {
  it('五个 site.* 参数原样下发并去除首尾空白', async () => {
    const { controller } = makeController({
      'site.icp': ' 京ICP备12345678号 ',
      'site.policeIcp': '京公网安备11010802000001号',
      'site.copyright': ' © 2026 蓝云 · 保留所有权利 ',
      'site.termsContent': '第一条\n\n第二条',
      'site.privacyContent': '我们重视你的隐私',
    });

    expect(await controller.get()).toEqual({
      icp: '京ICP备12345678号',
      policeIcp: '京公网安备11010802000001号',
      copyright: '© 2026 蓝云 · 保留所有权利',
      termsContent: '第一条\n\n第二条',
      privacyContent: '我们重视你的隐私',
    });
  });

  it('参数缺失或空白时回落空串（客户端据此展示内置文案）', async () => {
    const { controller } = makeController({ 'site.icp': '   ', 'site.copyright': '\n' });

    expect(await controller.get()).toEqual({
      icp: '',
      policeIcp: '',
      copyright: '',
      termsContent: '',
      privacyContent: '',
    });
  });
});
