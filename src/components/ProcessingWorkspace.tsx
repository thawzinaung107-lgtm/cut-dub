import '../lib/workspaceLocale'
import { useTranslation } from 'react-i18next'
import { ProcessingCenter } from './media'
import './Workspace.css'

export default function ProcessingWorkspace({ onOpenProject }: { onOpenProject: (id: string) => void }) {
  const { t } = useTranslation('workspace')
  return <div className="workspace-root flex h-full min-h-0 flex-col"><header className="workspace-status-toolbar text-xs"><h1 className="font-bold">{t('processingCenter')}</h1></header><div className="min-h-0 flex-1 overflow-auto p-5 sm:px-[35px] sm:py-6"><ProcessingCenter onOpenProject={onOpenProject} /></div></div>
}
