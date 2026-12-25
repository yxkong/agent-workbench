// WebKit can suspend animation frames while the window is occluded.
// Coalesce foreground updates and keep native placement/stream state moving in the background.
export function scheduleFrame(update: () => void) {
  let pending = true
  const cancel = () => {
    pending = false
    cancelAnimationFrame(frame)
    clearTimeout(timer)
  }
  function run() {
    if (!pending) return
    cancel()
    update()
  }
  const frame = requestAnimationFrame(run)
  const timer = setTimeout(run, 120)
  return cancel
}
