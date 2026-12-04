/** Typed locale dictionaries for the Scenario Drill view and its tab label. */
export const NS = 'gd-practice'

const en = {
  'view.label': 'Scenario Drill',
  'mode.group': 'Drill mode',
  'mode.drill': 'Scenario Drill',
  'mode.mock': 'Mock Discussion',
  'mode.mockHint': 'Mock Discussion is not available yet',
  'deck.label': 'Scenario Deck',
  'deck.reload': 'Reload decks',
  'deck.reloading': 'Reloading…',
  'warnings.show': 'Warnings ({count})',
  'warnings.hide': 'Hide warnings',
  'warnings.title': 'Deck load warnings',
  'list.label': 'Scenarios',
  'loading': 'Loading scenario decks…',
  'loading.overview': 'Loading deck…',
  'loading.detail': 'Loading scenario…',
  'error.title': 'Could not load scenario decks',
  'error.retry': 'Try again',
  'empty.title': 'No scenario decks found',
  'empty.hint': 'Add a deck under the configured decks root, then reload.',
  'detail.empty': 'Select a scenario to read it.',
  'detail.background': 'Background',
  'detail.priorTurns': 'Earlier turns',
  'detail.latestTurn': 'Latest turn',
  'detail.speakingCards': 'Recommended Speaking Cards',
  'detail.practiceScript': 'Practice script',
  'detail.seconds': '{seconds}s',
  'detail.a4': 'On A4 sheet',
  'detail.likelihood': 'Likelihood {value}/5',
  'detail.stage': 'Stage',
} as const

const zh: Record<ViewKey, string> = {
  'view.label': '情景演练',
  'mode.group': '演练模式',
  'mode.drill': '情景演练',
  'mode.mock': '模拟讨论',
  'mode.mockHint': '模拟讨论尚未开放',
  'deck.label': '情景库',
  'deck.reload': '重新加载情景库',
  'deck.reloading': '正在重新加载…',
  'warnings.show': '警告（{count}）',
  'warnings.hide': '收起警告',
  'warnings.title': '情景库加载警告',
  'list.label': '情景卡片列表',
  'loading': '正在加载情景库…',
  'loading.overview': '正在加载情景库…',
  'loading.detail': '正在加载情景…',
  'error.title': '无法加载情景库',
  'error.retry': '重试',
  'empty.title': '未找到情景库',
  'empty.hint': '在配置的情景库目录下添加情景库后重新加载。',
  'detail.empty': '选择左侧情景卡片查看内容。',
  'detail.background': '讨论背景',
  'detail.priorTurns': '前序发言',
  'detail.latestTurn': '最新发言',
  'detail.speakingCards': '推荐发言卡片',
  'detail.practiceScript': '训练参考稿',
  'detail.seconds': '{seconds} 秒',
  'detail.a4': '已入 A4 大纲',
  'detail.likelihood': '出现概率 {value}/5',
  'detail.stage': '阶段',
}

export type ViewKey = keyof typeof en
export { en, zh }

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'gd-practice': ViewKey
  }
}
