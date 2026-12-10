<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

type PlatformId = 'windows' | 'macos' | 'linux'

interface ReleaseAsset {
  name: string
  browser_download_url: string
}

interface ReleasePayload {
  tag_name?: string
  html_url?: string
  assets?: ReleaseAsset[]
}

const props = withDefaults(defineProps<{ locale?: 'zh' | 'en' }>(), {
  locale: 'zh',
})

const REPO = 'yudongyouqing/Conflux'
const RELEASES_FALLBACK = `https://github.com/${REPO}/releases`
const CLONE_CMD = 'git clone https://github.com/yudongyouqing/Conflux.git && cd Conflux && npm ci && npm run dev:desktop'

const detectedPlatform = ref<PlatformId>('windows')
const selectedPlatform = ref<PlatformId>('windows')
const releaseTag = ref<string>('')
const releaseUrl = ref<string>(RELEASES_FALLBACK)
const assets = ref<ReleaseAsset[]>([])
const copied = ref(false)

const isZh = computed(() => props.locale === 'zh')

const platforms: Array<{ id: PlatformId; label: string; extHint: string }> = [
  { id: 'windows', label: 'Windows', extHint: '.exe / .msi' },
  { id: 'macos', label: 'macOS', extHint: '.dmg' },
  { id: 'linux', label: 'Linux', extHint: '.AppImage / .deb' },
]

function detectOS(): PlatformId {
  if (typeof navigator === 'undefined') return 'windows'
  const ua = (
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    ''
  ).toLowerCase()
  if (ua.includes('mac') || ua.includes('darwin')) return 'macos'
  if (ua.includes('linux') || ua.includes('x11')) return 'linux'
  return 'windows'
}

function pickAsset(platform: PlatformId, list: ReleaseAsset[]): ReleaseAsset | undefined {
  const matchers: Record<PlatformId, RegExp[]> = {
    windows: [/\.exe$/i, /\.msi$/i],
    macos: [/\.dmg$/i, /macos.*\.tar\.gz$/i],
    linux: [/\.AppImage$/i, /\.deb$/i, /\.rpm$/i],
  }
  for (const re of matchers[platform]) {
    const found = list.find((a) => re.test(a.name))
    if (found) return found
  }
  return undefined
}

const activeAsset = computed(() => pickAsset(selectedPlatform.value, assets.value))
const activeDownloadUrl = computed(() => activeAsset.value?.browser_download_url || releaseUrl.value)

const primaryButtonLabel = computed(() => {
  const p = platforms.find((item) => item.id === selectedPlatform.value)!
  const ver = releaseTag.value ? ` ${releaseTag.value}` : ''
  if (activeAsset.value) {
    return isZh.value
      ? `下载 ${p.label} 安装包${ver}`
      : `Download for ${p.label}${ver}`
  }
  return isZh.value
    ? `前往 Releases 获取 ${p.label} 版本${ver}`
    : `Get ${p.label} build on Releases${ver}`
})

async function copyInstallCmd() {
  try {
    await navigator.clipboard.writeText(CLONE_CMD)
    copied.value = true
    window.setTimeout(() => {
      copied.value = false
    }, 1800)
  } catch {
    copied.value = false
  }
}

onMounted(async () => {
  const os = detectOS()
  detectedPlatform.value = os
  selectedPlatform.value = os

  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
    })
    if (!res.ok) return
    const data = (await res.json()) as ReleasePayload
    if (data.tag_name) releaseTag.value = data.tag_name
    if (data.html_url) releaseUrl.value = data.html_url
    if (Array.isArray(data.assets)) assets.value = data.assets
  } catch {
    // Graceful fallback to Releases page when offline or rate-limited
  }
})
</script>

<template>
  <section class="cfx-download-card">
    <div class="cfx-download-top">
      <div>
        <div class="cfx-download-eyebrow">
          <span>{{ isZh ? '桌面客户端 · Tauri v2' : 'Desktop App · Tauri v2' }}</span>
          <span v-if="releaseTag" class="cfx-version-badge">{{ releaseTag }}</span>
        </div>
        <h3>
          {{
            isZh
              ? '自动匹配你的操作系统，或一键从源码启动'
              : 'Matched to your OS, or run directly from source'
          }}
        </h3>
      </div>

      <div class="cfx-os-tabs" role="tablist" :aria-label="isZh ? '选择操作系统' : 'Select operating system'">
        <button
          v-for="p in platforms"
          :key="p.id"
          type="button"
          role="tab"
          :aria-selected="selectedPlatform === p.id"
          :class="['cfx-os-tab', { active: selectedPlatform === p.id }]"
          @click="selectedPlatform = p.id"
        >
          {{ p.label }}
        </button>
      </div>
    </div>

    <div class="cfx-download-actions">
      <a
        class="cfx-dl-primary"
        :href="activeDownloadUrl"
        target="_blank"
        rel="noopener noreferrer"
      >
        {{ primaryButtonLabel }}
      </a>
      <a
        class="cfx-dl-secondary"
        :href="releaseUrl"
        target="_blank"
        rel="noopener noreferrer"
      >
        {{ isZh ? '查看全部安装包与更新说明' : 'All installers & release notes' }}
      </a>
    </div>

    <div class="cfx-cmd-row">
      <code class="cfx-cmd-text">{{ CLONE_CMD }}</code>
      <button type="button" class="cfx-copy-btn" @click="copyInstallCmd">
        {{
          copied
            ? isZh
              ? '已复制'
              : 'Copied'
            : isZh
              ? '复制命令'
              : 'Copy'
        }}
      </button>
    </div>
  </section>
</template>
