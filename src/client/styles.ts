/**
 * Feature stylesheet installation. The compiled CSS text is injected into the
 * plugin's own style tag so plugin unload (and HMR replacement) removes it.
 */
declare const __GD_STYLE_TEXT__: string

const STYLE_ID = '@local/dsh-gd-practitioner'

/**
 * Append the compiled stylesheet and return its removal.
 * @returns disposer removing the style element this call appended.
 */
export function installStyles(): () => void {
  if (typeof document === 'undefined') return () => {}
  const tag = document.createElement('style')
  tag.dataset.plugin = STYLE_ID
  tag.dataset.pluginCss = STYLE_ID
  tag.textContent = __GD_STYLE_TEXT__
  document.head.appendChild(tag)
  return () => { tag.remove() }
}
