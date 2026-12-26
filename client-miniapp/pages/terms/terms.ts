/**
 * 用户协议（小程序内可读版本，与 Web /terms 口径一致）。
 * 与 privacy 共用同一套 WXML/WXSS 模板，内容由 data 驱动。
 * 后台「参数管理 → 用户协议正文」非空时优先展示后台版本，空则回落下方内置协议。
 */
import { contentToSections, fetchSiteConfig } from '../../services/site';

interface LegalSection {
  title: string;
  paragraphs: string[];
  bullets: string[];
}

const SECTIONS: LegalSection[] = [
  {
    title: '1. 协议的接受',
    paragraphs: [
      '欢迎使用「短句」（下称本产品）。注册、登录或使用本产品，即表示你已阅读并同意本协议及《隐私政策》。若你不同意本协议的任何内容，请立即停止使用。',
    ],
    bullets: [],
  },
  {
    title: '2. 服务内容',
    paragraphs: [
      '本产品提供英语短句学习服务，包括刷题与判分、间隔复习、AI 生成的题目与配图、情景闯关对话、句子接龙、组队打卡、每日句签、学习报告与成就体系等。我们可能随产品迭代调整功能。',
    ],
    bullets: [],
  },
  {
    title: '3. 账号注册与安全',
    paragraphs: [],
    bullets: [
      '你应提供真实、准确的注册信息并及时更新；',
      '账号仅限本人使用，请妥善保管密码；因保管不善导致的损失由你自行承担；',
      '如发现账号异常，请立即通过「反馈」入口联系我们；',
      '你可随时注销账号；注销后除法律法规要求保留的信息外，我们将删除或匿名化你的数据。',
    ],
  },
  {
    title: '4. 用户行为规范',
    paragraphs: [
      '你承诺遵守法律法规，不得实施以下行为。我们有权对违规内容采取删除、隐藏、限制功能等措施，并视情节暂停或注销违规账号。',
    ],
    bullets: [
      '发布违法违规、低俗、广告、垃圾或侵犯他人权益的内容（含接龙、投稿、反馈、群聊等 UGC）；',
      '留下联系方式或引流链接；',
      '利用技术手段刷题、刷榜、刷奖励或干扰服务正常运行；',
      '冒充他人或未经许可收集其他用户信息。',
    ],
  },
  {
    title: '5. 知识产权',
    paragraphs: [
      '本产品的软件、界面、题库内容（含 AI 生成内容）、商标等权利归我们或相关权利人所有。你在接龙、投稿等版块发布的内容，你保留其权利，并授予我们在本产品范围内免费展示、传播的许可；未经许可，不得擅自使用本产品内容。',
    ],
    bullets: [],
  },
  {
    title: '6. 免责声明',
    paragraphs: [],
    bullets: [
      '本产品按现状提供；因网络、设备或第三方服务导致的中断或数据丢失，我们不承担责任；',
      'AI 生成的内容仅供学习参考，不构成任何专业建议；',
      '学习效果因人而异，我们不对学习成果作担保。',
    ],
  },
  {
    title: '7. 协议的变更与终止',
    paragraphs: [
      '我们可能根据业务需要修订本协议，修订后的协议自公布之日起生效。若你不同意修订内容，应停止使用并注销账号；继续使用视为接受新协议。我们有权在必要时暂停或终止服务，并提前通过站内通知告知。',
    ],
    bullets: [],
  },
  {
    title: '8. 法律适用与联系',
    paragraphs: [
      '本协议适用中华人民共和国法律。因本协议产生的争议，双方应友好协商；协商不成的，任何一方均可向我们所在地有管辖权的人民法院起诉。联系方式：产品内「反馈」入口。',
    ],
    bullets: [],
  },
];

Page({
  data: {
    title: '用户协议',
    updatedAt: '2026-11-15',
    sections: SECTIONS,
  },

  async onLoad() {
    const site = await fetchSiteConfig();
    const content = site.termsContent.trim();
    if (content) {
      this.setData({ sections: contentToSections(content) });
    }
  },
});
