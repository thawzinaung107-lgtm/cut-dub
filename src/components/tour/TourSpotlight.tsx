export type SpotlightRect = { top: number; left: number; width: number; height: number }

export function TourSpotlight({ rect }: { rect: SpotlightRect | null }) {
  return rect
    ? <div aria-hidden="true" className="tour-spotlight" style={{ top: rect.top - 6, left: rect.left - 6, width: rect.width + 12, height: rect.height + 12 }} />
    : <div aria-hidden="true" className="tour-dimmer" />
}
