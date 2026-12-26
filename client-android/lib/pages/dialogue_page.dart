/// 情景闯关 · 固定选项作答页（路由 /stages/:id）。
///
/// 与 Web 端 `stages/[id].vue` 对齐：每轮 NPC 说 1~2 句，玩家从 5 个预生成选项里
/// 选出正确回答（游玩时不调用 AI）。选对推进下一轮，最后一轮选对即通关；
/// 选错原地重选并累计错误，累计 3 次判闯关失败，需重新开始。
/// 翻译开关关掉可拿 +50% 经验（服务端按作答时是否开着翻译判定）。
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:go_router/go_router.dart';

import '../api/api_exception.dart';
import '../api/models/stage.dart';
import '../api/stage_api.dart';
import '../theme.dart';
import '../widgets/app_card.dart';
import '../widgets/press_scale.dart';

const List<String> _optionLabels = <String>['A', 'B', 'C', 'D', 'E'];

class DialoguePage extends ConsumerStatefulWidget {
  const DialoguePage({required this.id, this.scriptId, super.key});

  final int id;

  /// 所属剧本 id（从剧本页跳入时带上，用于返回时刷新剧本页的领奖状态）。
  /// 从地图页直接深链进入时为空。
  final int? scriptId;

  @override
  ConsumerState<DialoguePage> createState() => _DialoguePageState();
}

class _DialoguePageState extends ConsumerState<DialoguePage> {
  final ScrollController _scroll = ScrollController();

  StageDialogue? _dialogue;
  List<StageDialogueMessage> _messages = <StageDialogueMessage>[];
  bool _loading = true;
  bool _submitting = false;
  bool _ending = false;
  bool _showTranslation = true;
  bool _claimed = false;
  String? _error;
  int? _wrongOptionId;
  String? _wrongTip;

  /// nameEn → emoji，给 NPC 消息找头像。
  Map<String, String> get _roleEmoji {
    final map = <String, String>{};
    for (final role in _dialogue?.roles ?? const <StageRole>[]) {
      map[role.nameEn] = role.emoji;
    }
    return map;
  }

  bool get _ended => _dialogue != null && _dialogue!.status != 'active';

  bool get _cleared => _dialogue?.cleared ?? false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  void _applyDialogue(StageDialogue dialogue) {
    _dialogue = dialogue;
    _messages = List<StageDialogueMessage>.from(dialogue.messages);
    _showTranslation = dialogue.showTranslation;
    _claimed = false;
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
      _wrongOptionId = null;
      _wrongTip = null;
    });
    try {
      final api = ref.read(stageApiProvider);
      final existing = await api.dialogue(widget.id);
      final dialogue = existing ?? await api.startDialogue(widget.id);
      if (!mounted) return;
      setState(() {
        _applyDialogue(dialogue);
        _loading = false;
      });
      _scrollToEnd();
    } on ApiException catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error.message;
        _loading = false;
      });
    }
  }

  Future<void> _restart() async {
    setState(() {
      _loading = true;
      _wrongOptionId = null;
      _wrongTip = null;
    });
    try {
      final api = ref.read(stageApiProvider);
      final dialogue = await api.startDialogue(widget.id, restart: true);
      if (!mounted) return;
      setState(() {
        _applyDialogue(dialogue);
        _loading = false;
      });
      _scrollToEnd();
    } on ApiException catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error.message;
        _loading = false;
      });
    }
  }

  /// 点选一个回答提交判题。
  Future<void> _pick(int optionId) async {
    if (_submitting || _ending || _ended) {
      return;
    }
    setState(() {
      _submitting = true;
      _wrongTip = null;
    });
    try {
      final result = await ref.read(stageApiProvider).answer(widget.id, optionId);
      if (!mounted) return;
      setState(() {
        _dialogue = result.view;
        _messages = List<StageDialogueMessage>.from(result.view.messages);
        _showTranslation = result.view.showTranslation;
        _submitting = false;
        if (!result.correct && !result.failed) {
          _wrongOptionId = optionId;
          _wrongTip =
              '这个回答不太合适，再想想（已错 ${result.view.wrongCount}/${result.view.maxWrong}）';
        } else {
          _wrongOptionId = null;
          _wrongTip = null;
        }
      });
      _scrollToEnd();
      if (!mounted) return;
      if (result.failed) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('闯关失败，重新开始吧')),
        );
      } else if (result.view.cleared) {
        ScaffoldMessenger.of(context).showSnackBar(
          const SnackBar(content: Text('通关成功！')),
        );
      }
    } on ApiException catch (error) {
      if (!mounted) return;
      setState(() => _submitting = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  Future<void> _toggleTranslation(bool value) async {
    setState(() => _showTranslation = value);
    try {
      final api = ref.read(stageApiProvider);
      final next = await api.setTranslation(widget.id, value);
      if (!mounted) return;
      setState(() => _showTranslation = next);
    } on ApiException catch (error) {
      if (!mounted) return;
      setState(() => _showTranslation = !value);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  Future<void> _confirmEnd() async {
    if (_ending || _ended) {
      return;
    }
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('放弃本关'),
        content: const Text('放弃后本局不计通关，可以重新开始。确定放弃？'),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('继续答题'),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text('放弃'),
          ),
        ],
      ),
    );
    if (confirmed != true || !mounted) {
      return;
    }
    setState(() => _ending = true);
    try {
      final view = await ref.read(stageApiProvider).endDialogue(widget.id);
      if (!mounted) return;
      setState(() {
        _dialogue = view;
        _messages = List<StageDialogueMessage>.from(view.messages);
        _ending = false;
      });
    } on ApiException catch (error) {
      if (!mounted) return;
      setState(() => _ending = false);
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  Future<void> _claim() async {
    try {
      final api = ref.read(stageApiProvider);
      final result = await api.claim(widget.id);
      ref.invalidate(stageOverviewProvider);
      if (!mounted) return;
      setState(() => _claimed = true);
      final gained = result.rewardXp + result.bonusXp;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(result.alreadyClaimed ? '奖励已领取' : '领取成功 +$gained 经验')),
      );
    } on ApiException catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  void _backToMap() {
    if (widget.scriptId != null) {
      ref.invalidate(stageScriptProvider(widget.scriptId!));
    }
    ref.invalidate(stageOverviewProvider);
    if (context.canPop()) {
      context.pop();
    } else {
      context.go('/stages');
    }
  }

  void _scrollToEnd() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_scroll.hasClients) {
        _scroll.animateTo(
          _scroll.position.maxScrollExtent,
          duration: const Duration(milliseconds: 280),
          curve: Curves.easeOut,
        );
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;

    return Scaffold(
      backgroundColor: colors.canvas,
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        elevation: 0,
        leading: IconButton(
          icon: const Icon(Icons.chevron_left_rounded, size: 24),
          onPressed: () => context.pop(),
        ),
        title: Text(_dialogue?.title ?? '情景闯关'),
        centerTitle: true,
        actions: <Widget>[
          Row(
            children: <Widget>[
              Icon(Icons.translate_rounded, size: 18, color: colors.inkSoft),
              Switch(
                value: _showTranslation,
                activeColor: colors.brand,
                onChanged: _ended || _loading ? null : _toggleTranslation,
              ),
            ],
          ),
          const SizedBox(width: 6),
        ],
      ),
      body: SafeArea(
        bottom: false,
        child: _loading
            ? const Center(child: CircularProgressIndicator())
            : _error != null
                ? Padding(
                    padding: const EdgeInsets.all(16),
                    child: AppCard(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Text('加载失败：$_error', style: TextStyle(color: colors.danger)),
                          const SizedBox(height: 10),
                          OutlinedButton(onPressed: _load, child: const Text('重试')),
                        ],
                      ),
                    ),
                  )
                : _buildBody(colors),
      ),
    );
  }

  Widget _buildBody(AppColors colors) {
    final dialogue = _dialogue!;
    final round = _ended ? null : dialogue.currentRound;

    return Column(
      children: <Widget>[
        Expanded(
          child: ListView(
            controller: _scroll,
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
            children: <Widget>[
              // 目标卡
              AppCard(
                padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
                radius: 18,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Icon(Icons.flag_rounded, size: 16, color: colors.brand),
                        const SizedBox(width: 6),
                        const Text(
                          '本关目标',
                          style: TextStyle(fontSize: 12, fontWeight: FontWeight.w700),
                        ),
                        const Spacer(),
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                          decoration: BoxDecoration(
                            color: colors.cardMuted,
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(
                            _ended
                                ? '共 ${dialogue.totalRounds} 轮'
                                : '第 ${dialogue.turnCount + 1} / ${dialogue.totalRounds} 轮',
                            style: TextStyle(fontSize: 10.5, color: colors.inkSoft),
                          ),
                        ),
                        const SizedBox(width: 6),
                        Container(
                          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
                          decoration: BoxDecoration(
                            color: dialogue.wrongCount >= dialogue.maxWrong
                                ? colors.danger.withValues(alpha: 0.12)
                                : colors.cardMuted,
                            borderRadius: BorderRadius.circular(999),
                          ),
                          child: Text(
                            '容错 ${dialogue.wrongCount}/${dialogue.maxWrong}',
                            style: TextStyle(
                              fontSize: 10.5,
                              color: dialogue.wrongCount >= dialogue.maxWrong
                                  ? colors.danger
                                  : colors.inkSoft,
                            ),
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 6),
                    Text(
                      dialogue.goal,
                      style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkSoft),
                    ),
                    const SizedBox(height: 8),
                    if (dialogue.roles.isNotEmpty)
                      Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        children: <Widget>[
                          for (final role in dialogue.roles)
                            Container(
                              padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                              decoration: BoxDecoration(
                                color: colors.brand.withValues(alpha: 0.1),
                                borderRadius: BorderRadius.circular(999),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: <Widget>[
                                  Text(role.emoji, style: const TextStyle(fontSize: 14)),
                                  const SizedBox(width: 4),
                                  Text(
                                    role.name,
                                    style: TextStyle(fontSize: 11, color: colors.brand),
                                  ),
                                ],
                              ),
                            ),
                        ],
                      ),
                  ],
                ),
              ),
              const SizedBox(height: 12),
              for (final message in _messages)
                _Bubble(
                  message: message,
                  colors: colors,
                  showTranslation: _showTranslation,
                  emoji: message.role == 'user' ? null : (_roleEmoji[message.speaker] ?? '🤖'),
                ),
              if (_ended)
                _Recap(
                  dialogue: dialogue,
                  claimed: _claimed,
                  onClaim: _claim,
                ),
              const SizedBox(height: 8),
            ],
          ),
        ),

        // 进行中：固定 5 选 1 选项
        if (!_ended) ...<Widget>[
          if (round != null)
            Container(
              padding: const EdgeInsets.fromLTRB(16, 10, 16, 10),
              decoration: BoxDecoration(
                color: colors.card,
                border: Border(top: BorderSide(color: colors.line)),
              ),
              child: SafeArea(
                top: false,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    if (_wrongTip != null)
                      Container(
                        width: double.infinity,
                        margin: const EdgeInsets.only(bottom: 8),
                        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
                        decoration: BoxDecoration(
                          color: colors.danger.withValues(alpha: 0.1),
                          borderRadius: BorderRadius.circular(10),
                        ),
                        child: Text(
                          _wrongTip!,
                          style: TextStyle(fontSize: 11.5, color: colors.danger),
                        ),
                      ),
                    Text(
                      '选出最合适的回答：',
                      style: TextStyle(fontSize: 11.5, fontWeight: FontWeight.w600, color: colors.inkSoft),
                    ),
                    const SizedBox(height: 8),
                    ConstrainedBox(
                      constraints: BoxConstraints(
                        maxHeight: MediaQuery.of(context).size.height * 0.42,
                      ),
                      child: SingleChildScrollView(
                        child: Column(
                          children: <Widget>[
                            for (var i = 0; i < round.options.length; i += 1)
                              _OptionTile(
                                label: _optionLabels.length > i ? _optionLabels[i] : '${i + 1}',
                                option: round.options[i],
                                wrong: _wrongOptionId == round.options[i].id,
                                showTranslation: _showTranslation,
                                disabled: _submitting,
                                colors: colors,
                                onTap: () => _pick(round.options[i].id),
                              ),
                          ],
                        ),
                      ),
                    ),
                    const SizedBox(height: 4),
                    Row(
                      children: <Widget>[
                        Expanded(
                          child: Text(
                            _showTranslation
                                ? '关掉右上「翻译」通关经验 +50% · 选错可重选，累计错 ${dialogue.maxWrong} 次本关失败'
                                : '已隐藏翻译 · 选错可重选，累计错 ${dialogue.maxWrong} 次本关失败',
                            style: TextStyle(fontSize: 10, height: 1.4, color: colors.inkFaint),
                          ),
                        ),
                        TextButton(
                          onPressed: _ending ? null : _confirmEnd,
                          style: TextButton.styleFrom(
                            minimumSize: Size.zero,
                            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                          ),
                          child: Text(
                            '放弃本关',
                            style: TextStyle(fontSize: 11, color: colors.inkFaint),
                          ),
                        ),
                      ],
                    ),
                  ],
                ),
              ),
            ),
        ] else
          Container(
            padding: const EdgeInsets.fromLTRB(16, 12, 16, 16),
            decoration: BoxDecoration(
              color: colors.card,
              border: Border(top: BorderSide(color: colors.line)),
            ),
            child: SafeArea(
              top: false,
              child: Row(
                children: <Widget>[
                  Expanded(
                    child: OutlinedButton(
                      onPressed: _restart,
                      child: Text(_cleared ? '再挑战一次' : '重新开始'),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: FilledButton(
                      onPressed: _backToMap,
                      child: const Text('返回地图'),
                    ),
                  ),
                ],
              ),
            ),
          ),
      ],
    );
  }
}

/// 一个选项卡片（A~E + 英文 + 中文；选错标红）。
class _OptionTile extends StatelessWidget {
  const _OptionTile({
    required this.label,
    required this.option,
    required this.wrong,
    required this.showTranslation,
    required this.disabled,
    required this.colors,
    required this.onTap,
  });

  final String label;
  final StageRoundOption option;
  final bool wrong;
  final bool showTranslation;
  final bool disabled;
  final AppColors colors;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: PressScale(
        onTap: disabled ? null : onTap,
        scale: 0.98,
        child: Container(
          width: double.infinity,
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
          decoration: BoxDecoration(
            color: wrong ? colors.danger.withValues(alpha: 0.08) : colors.card,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(
              color: wrong ? colors.danger.withValues(alpha: 0.5) : colors.line,
              width: 1.2,
            ),
          ),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Container(
                width: 22,
                height: 22,
                margin: const EdgeInsets.only(top: 1),
                decoration: BoxDecoration(
                  color: wrong ? colors.danger : colors.cardMuted,
                  borderRadius: BorderRadius.circular(7),
                ),
                alignment: Alignment.center,
                child: Text(
                  label,
                  style: TextStyle(
                    fontSize: 11,
                    fontWeight: FontWeight.w700,
                    color: wrong ? Colors.white : colors.inkSoft,
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Text(
                      option.en,
                      style: TextStyle(fontSize: 13.5, height: 1.45, color: colors.ink),
                    ),
                    if (showTranslation && option.zh.isNotEmpty) ...<Widget>[
                      const SizedBox(height: 2),
                      Text(
                        option.zh,
                        style: TextStyle(fontSize: 11, height: 1.4, color: colors.inkFaint),
                      ),
                    ],
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 单条对话气泡。
class _Bubble extends StatelessWidget {
  const _Bubble({
    required this.message,
    required this.colors,
    required this.showTranslation,
    this.emoji,
  });

  final StageDialogueMessage message;
  final AppColors colors;

  /// 翻译开关：关闭时隐藏中文（与 Web 端一致）
  final bool showTranslation;
  final String? emoji;

  @override
  Widget build(BuildContext context) {
    final bool isUser = message.role == 'user';

    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Row(
        mainAxisAlignment: isUser ? MainAxisAlignment.end : MainAxisAlignment.start,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          if (!isUser) ...<Widget>[
            Container(
              width: 34,
              height: 34,
              margin: const EdgeInsets.only(right: 8, top: 2),
              decoration: BoxDecoration(
                color: colors.brand.withValues(alpha: 0.12),
                shape: BoxShape.circle,
              ),
              child: Center(
                child: Text(
                  emoji ?? '🤖',
                  style: const TextStyle(fontSize: 18),
                ),
              ),
            ),
          ],
          Flexible(
            child: Column(
              crossAxisAlignment: isUser ? CrossAxisAlignment.end : CrossAxisAlignment.start,
              children: <Widget>[
                if (!isUser && message.speaker != null && message.speaker!.isNotEmpty)
                  Padding(
                    padding: const EdgeInsets.only(left: 4, bottom: 3),
                    child: Text(
                      message.speaker!,
                      style: TextStyle(fontSize: 11, color: colors.inkFaint),
                    ),
                  ),
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 10),
                  decoration: BoxDecoration(
                    color: isUser ? colors.brand : colors.card,
                    borderRadius: BorderRadius.only(
                      topLeft: const Radius.circular(16),
                      topRight: const Radius.circular(16),
                      bottomLeft: Radius.circular(isUser ? 16 : 4),
                      bottomRight: Radius.circular(isUser ? 4 : 16),
                    ),
                    boxShadow: isUser
                        ? null
                        : <BoxShadow>[
                            BoxShadow(
                              color: colors.shadow.withValues(alpha: 0.05),
                              blurRadius: 10,
                              offset: const Offset(0, 4),
                            ),
                          ],
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      Text(
                        message.contentEn,
                        style: TextStyle(
                          fontSize: 13.5,
                          height: 1.5,
                          color: isUser ? Colors.white : colors.ink,
                        ),
                      ),
                      if (showTranslation &&
                          message.contentZh != null &&
                          message.contentZh!.isNotEmpty)
                        Padding(
                          padding: const EdgeInsets.only(top: 3),
                          child: Text(
                            message.contentZh!,
                            style: TextStyle(
                              fontSize: 11,
                              height: 1.4,
                              color: isUser
                                  ? Colors.white.withValues(alpha: 0.78)
                                  : colors.inkFaint,
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

/// 复盘面板：通关 / 失败 / 放弃后的总结 + 亮点 + 改进 + 领奖。
class _Recap extends StatelessWidget {
  const _Recap({
    required this.dialogue,
    required this.claimed,
    required this.onClaim,
  });

  final StageDialogue dialogue;
  final bool claimed;
  final VoidCallback onClaim;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    final cleared = dialogue.cleared;
    final failed = dialogue.status == 'failed';
    final feedback = dialogue.feedback;
    final title = cleared ? '通关成功' : (failed ? '闯关失败' : '本局结束');

    return AppCard(
      padding: const EdgeInsets.fromLTRB(16, 14, 16, 14),
      radius: 20,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Row(
            children: <Widget>[
              Icon(
                cleared
                    ? Icons.emoji_events_rounded
                    : (failed ? Icons.gpp_bad_rounded : Icons.menu_book_rounded),
                size: 20,
                color: cleared ? colors.gold : (failed ? colors.danger : colors.brand),
              ),
              const SizedBox(width: 8),
              Text(
                title,
                style: TextStyle(
                  fontSize: 16,
                  fontWeight: FontWeight.w800,
                  color: cleared ? colors.gold : (failed ? colors.danger : colors.ink),
                ),
              ),
            ],
          ),
          if (dialogue.summary != null && dialogue.summary!.isNotEmpty) ...<Widget>[
            const SizedBox(height: 10),
            Text(
              dialogue.summary!,
              style: TextStyle(fontSize: 13, height: 1.6, color: colors.inkSoft),
            ),
          ],
          if (feedback != null) ...<Widget>[
            if (feedback.highlights.isNotEmpty) ...<Widget>[
              const SizedBox(height: 12),
              _FeedbackList(
                icon: Icons.thumb_up_rounded,
                color: colors.success,
                title: '亮点',
                items: feedback.highlights,
              ),
            ],
            if (feedback.improvements.isNotEmpty) ...<Widget>[
              const SizedBox(height: 10),
              _FeedbackList(
                icon: Icons.tips_and_updates_rounded,
                color: colors.brand,
                title: '可以更好',
                items: feedback.improvements,
              ),
            ],
          ],
          if (cleared && !claimed) ...<Widget>[
            const SizedBox(height: 14),
            SizedBox(
              width: double.infinity,
              height: 46,
              child: FilledButton(
                onPressed: onClaim,
                style: FilledButton.styleFrom(
                  backgroundColor: colors.gold,
                  foregroundColor: Colors.white,
                ),
                child: const Text('领取通关奖励'),
              ),
            ),
          ],
        ],
      ),
    );
  }
}

class _FeedbackList extends StatelessWidget {
  const _FeedbackList({
    required this.icon,
    required this.color,
    required this.title,
    required this.items,
  });

  final IconData icon;
  final Color color;
  final String title;
  final List<String> items;

  @override
  Widget build(BuildContext context) {
    final colors = context.colors;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Row(
          children: <Widget>[
            Icon(icon, size: 15, color: color),
            const SizedBox(width: 6),
            Text(
              title,
              style: TextStyle(fontSize: 12.5, fontWeight: FontWeight.w700, color: color),
            ),
          ],
        ),
        const SizedBox(height: 6),
        for (final item in items)
          Padding(
            padding: const EdgeInsets.only(bottom: 4),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Text('· ', style: TextStyle(fontSize: 13, color: colors.inkSoft)),
                Expanded(
                  child: Text(
                    item,
                    style: TextStyle(fontSize: 12.5, height: 1.5, color: colors.inkSoft),
                  ),
                ),
              ],
            ),
          ),
      ],
    );
  }
}
