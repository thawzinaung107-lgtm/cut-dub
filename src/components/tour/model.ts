export const TOUR_VERSION = 1
export const tourSteps = ['create', 'projects', 'editor', 'export'] as const
export type TourStep = typeof tourSteps[number]
export type TourLocale = 'en' | 'my'
