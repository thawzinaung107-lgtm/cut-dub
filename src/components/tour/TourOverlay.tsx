import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import { TourSpotlight, type SpotlightRect } from './TourSpotlight'
import { TourPopover, type TourPopoverProps } from './TourPopover'
import { tourSteps } from './model'

function useTargetRect(step: number) {
  const [rect, setRect] = useState<SpotlightRect | null>(null)
  const [viewport, setViewport] = useState({ width: window.innerWidth, height: window.innerHeight })
  useLayoutEffect(() => {
    let target: Element | null = null
    let frame = 0
    const measure = () => {
      frame = 0
      const width = window.innerWidth
      const height = window.innerHeight
      setViewport((old) => old.width === width && old.height === height ? old : { width, height })
      const next = document.querySelector(`[data-tour="${tourSteps[step]}"]`)
      if (next !== target) {
        if (target) resize.unobserve(target)
        target = next
        if (target) resize.observe(target)
      }
      const bounds = target?.getBoundingClientRect()
      let visible: SpotlightRect | null = null
      if (bounds && bounds.width > 0 && bounds.height > 0 && bounds.right > 0 && bounds.bottom > 0 && bounds.left < width && bounds.top < height && getComputedStyle(target!).visibility !== 'hidden') {
        const left = Math.max(0, bounds.left)
        const top = Math.max(0, bounds.top)
        visible = { left, top, width: Math.min(width, bounds.right) - left, height: Math.min(height, bounds.bottom) - top }
      }
      setRect((old) => old?.left === visible?.left && old?.top === visible?.top && old?.width === visible?.width && old?.height === visible?.height ? old : visible)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure) }
    const resize = new ResizeObserver(schedule)
    const mutation = new MutationObserver(schedule)
    mutation.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-tour', 'hidden'] })
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    measure()
    return () => {
      resize.disconnect()
      mutation.disconnect()
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
    }
  }, [step])
  return { rect, viewport }
}

export function TourOverlay(props: Omit<TourPopoverProps, 'rect' | 'viewport'>) {
  const dialog = useRef<HTMLDialogElement>(null)
  const { rect, viewport } = useTargetRect(props.step)
  useEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()
    return () => element.close()
  }, [])
  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (props.saving || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'ArrowRight' && props.step < tourSteps.length - 1) {
      event.preventDefault()
      props.onNext()
    }
    if (event.key === 'ArrowLeft' && props.step > 0) {
      event.preventDefault()
      props.onBack()
    }
  }
  return createPortal(<dialog ref={dialog} className="tour-dialog" aria-labelledby="welcome-tour-title" aria-describedby="welcome-tour-description"
    onKeyDown={onKeyDown} onCancel={(event) => { event.preventDefault(); if (!props.saving) props.onComplete() }}>
    <TourSpotlight rect={rect} />
    <TourPopover {...props} rect={rect} viewport={viewport} />
  </dialog>, document.body)
}
