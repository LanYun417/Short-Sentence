/**
 * 页面级 SEO（标题 / 描述 / 收录策略 / 分享卡片 / 关键词）。
 *
 * 为什么封装而不是每页手写 useSeoMeta：
 * 1. 字段成套出现（title / description / og / robots），逐页手写必漏；
 * 2. 「私有页必须 noindex」是硬性要求——做成**默认值**比每页记得传更可靠，
 *    公开页显式 `indexable: true` 才放开，属于「安全默认」设计；
 * 3. OG 标题统一补品牌后缀：`titleTemplate` 只作用于 `<title>`，`og:title`
 *    不补就会变成分享出去只有「登录」两个字的卡片。
 *
 * canonical / og:url / og:locale / og:site_name 由 @nuxtjs/seo 的 seo-utils 自动生成
 * （实测 SSR 输出正确），这里不再重复声明，避免出现两条 canonical。
 *
 * 为什么只用 Open Graph、不写 twitter:* 标签：
 * unhead v3 已把 twitter:* 判定为弃用（浏览器控制台会刷
 * "twitter:card is deprecated. Use Open Graph metadata instead."），
 * OG 的 og:title / og:description / og:image 已是社交平台的事实标准，
 * 多写一份 twitter 标签只会带来噪音告警。
 */
interface PageSeoOptions {
  /** 页面短标题（品牌后缀由 nuxt.config 的 titleTemplate 统一拼接） */
  title: string;
  /** 页面描述（meta description 与 og:description 共用） */
  description: string;
  /**
   * 是否允许收录。默认 false。
   * 本站多数页面在登录后，对爬虫没有内容，进索引只会稀释站点质量；
   * 公开页（落地页 / 登录 / 注册 / 下载 / 法务页）才显式传 true。
   */
  indexable?: boolean;
  /**
   * 页面专属分享图（站内相对路径）。
   * 不传则用 app.vue 里声明的站点兜底图——两者不要都设，
   * 同名 og:image 会被 unhead 合并，反而可能挤掉兜底图的尺寸标签。
   */
  image?: string;
  /** 页面类型：普通页 website；政策 / 协议类长文页用 article */
  type?: 'website' | 'article';
  /** 关键词（可选；给仍参考 keywords 的搜索引擎，只在真正相关的公开页少量填写） */
  keywords?: string;
  /** 文章类页面的更新日期（YYYY-MM-DD），输出 article:modified_time */
  modifiedDate?: string;
}

/** 可索引页面的 robots 指令：放开大图预览与更长摘要，对富媒体结果更友好。 */
const INDEXABLE_ROBOTS = 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1';

export function usePageSeo(options: PageSeoOptions): void {
  const { title, description, indexable = false, image, type = 'website', keywords, modifiedDate } = options;

  const site = useSiteConfig();
  const siteName = typeof site.name === 'string' && site.name ? site.name : '短句';
  // 条件调用 useAbsoluteUrl：同一页面 options 恒定，不会跨渲染改变 hooks 顺序
  const ogImage = image ? useAbsoluteUrl(image) : undefined;

  useSeoMeta({
    title,
    description,
    // 未开放收录的页面：noindex + nofollow 双保险（不进索引，也不传递权重）
    robots: indexable ? INDEXABLE_ROBOTS : 'noindex, nofollow',
    // 分享卡片标题带品牌后缀，避免出现只有「登录」「下载短句 App」的孤立标题
    ogTitle: `${title} · ${siteName}`,
    ogDescription: description,
    ogType: type,
    ...(ogImage ? { ogImage } : {}),
    ...(keywords ? { keywords } : {}),
  });

  if (modifiedDate) {
    useHead({
      meta: [{ property: 'article:modified_time', content: modifiedDate }],
    });
  }
}
