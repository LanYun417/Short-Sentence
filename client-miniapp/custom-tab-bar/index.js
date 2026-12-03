/* global Component, wx */
Component({
  data: {
    selected: 0,
    list: [
      {
        pagePath: '/pages/index/index',
        text: '练习',
        icon: '/assets/tabbar/practice.png',
        activeIcon: '/assets/tabbar/practice-active.png',
      },
      {
        pagePath: '/pages/growth/growth',
        text: '成长',
        icon: '/assets/tabbar/growth.png',
        activeIcon: '/assets/tabbar/growth-active.png',
      },
      {
        pagePath: '/pages/leaderboard/leaderboard',
        text: '排行',
        icon: '/assets/tabbar/rank.png',
        activeIcon: '/assets/tabbar/rank-active.png',
      },
      {
        pagePath: '/pages/profile/profile',
        text: '我的',
        icon: '/assets/tabbar/profile.png',
        activeIcon: '/assets/tabbar/profile-active.png',
      },
    ],
  },

  methods: {
    onTap(event) {
      const index = Number(event.currentTarget.dataset.index);
      const item = this.data.list[index];
      if (!item || index === this.data.selected) {
        return;
      }
      this.setData({ selected: index });
      wx.switchTab({ url: item.pagePath });
    },
  },
});
