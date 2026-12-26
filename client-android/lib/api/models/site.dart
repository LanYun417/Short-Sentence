/// 站点公开配置（备案号 / 版权 / 自定义协议正文）。
///
/// 对应后端 `@Controller('client/site')` 的 `SitePublicConfig`，
/// 与 Web 端 `useSiteFiling` 的 `SiteFiling` 同构。
library;

/// 站点公开配置。
class SiteConfig {
  const SiteConfig({
    required this.icp,
    required this.policeIcp,
    this.copyright = '',
    this.termsContent = '',
    this.privacyContent = '',
  });

  /// 网站备案号（ICP），空串 = 未设置
  final String icp;

  /// 公安备案号，空串 = 未设置
  final String policeIcp;

  /// 版权信息，空串 = 未设置
  final String copyright;

  /// 自定义用户协议正文（纯文本，空行分段），空串 = 用内置协议
  final String termsContent;

  /// 自定义隐私政策正文（纯文本，空行分段），空串 = 用内置政策
  final String privacyContent;

  factory SiteConfig.fromJson(Map<String, dynamic> json) {
    return SiteConfig(
      icp: (json['icp'] as String?) ?? '',
      policeIcp: (json['policeIcp'] as String?) ?? '',
      copyright: (json['copyright'] as String?) ?? '',
      termsContent: (json['termsContent'] as String?) ?? '',
      privacyContent: (json['privacyContent'] as String?) ?? '',
    );
  }
}
