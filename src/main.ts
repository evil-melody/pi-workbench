import { createApp } from 'vue'
import App from './App.vue'
import router from './router'
import { initTheme } from './theme'
import { initLocale, i18n } from './i18n'
import './styles/base.css'
import './styles/ui-kit.css'
import './styles/buttons.css'
import './styles/agent-ops.css'
import './styles/scrollbar-hide.css'

import { installWebLogBridge } from './composables/useWebLog'
import { initOverlayScrollbars } from './composables/overlayScroll'

// 首屏同步定主题与语言，避免加载瞬间闪一下反色或中文。
initTheme()
initLocale()
// 桌面模式下把前端日志接到终端：运行时缺陷（卡死 / 没反应）靠它留现场。
installWebLogBridge()

createApp(App).use(router).use(i18n).mount('#app')
// 浮条引擎要在 #app 落地后才能扫到滚动容器。
initOverlayScrollbars()
