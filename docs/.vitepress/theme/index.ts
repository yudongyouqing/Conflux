import DefaultTheme from 'vitepress/theme'
import type { Theme } from 'vitepress'
import DownloadBar from './DownloadBar.vue'
import './custom.css'

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component('DownloadBar', DownloadBar)
  },
} satisfies Theme
