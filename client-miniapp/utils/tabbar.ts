/**
 * 自定义 TabBar 选中态同步。
 *
 * 原生 TabBar 的选中态由框架维护；custom-tab-bar 下需要每个 Tab 页在 onShow 主动回写，
 * 否则从二级页返回时高亮会停留在上一次的 tab。
 */
export function selectTabBar(page: unknown, index: number): void {
  const instance = page as {
    getTabBar?: () => { setData?: (data: { selected: number }) => void } | undefined;
  };
  instance.getTabBar?.()?.setData?.({ selected: index });
}
