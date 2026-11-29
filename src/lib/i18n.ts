import i18n from 'i18next'
import { initReactI18next } from 'react-i18next'
import enCommon from '../locales/en/common.json'
import enHome from '../locales/en/home.json'
import myCommon from '../locales/my/common.json'
import myHome from '../locales/my/home.json'

export type Locale = 'en' | 'my'

let locale: Locale = 'my'
try {
  const saved = localStorage.getItem('capdub_locale')
  if (saved === 'en' || saved === 'my') locale = saved
} catch { /* Storage may be unavailable; the default remains Myanmar. */ }

void i18n.use(initReactI18next).init({
  resources: {
    en: { common: enCommon, home: enHome },
    my: { common: myCommon, home: myHome },
  },
  lng: locale,
  fallbackLng: 'en',
  supportedLngs: ['en', 'my'],
  defaultNS: 'common',
  interpolation: { escapeValue: false },
  initAsync: false,
})

export default i18n
