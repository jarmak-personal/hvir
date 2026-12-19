import type { ReactElement } from 'react'

import type { HostPath } from '../../../shared'
import type { AppSettings } from '../settings/settings'
import type { AppTheme } from '../theme'
import type { useProjectSession } from '../workspaces/project-session'
import { SessionDialog } from '../workspaces/SessionDialog'
import { SshPromptDialog } from '../workspaces/SshPromptDialog'
import { TerminalBareNamePickerDialog } from './TerminalBareNamePickerDialog'
import type { useTerminalPathActivation } from './use-terminal-path-activation'
import type { useWorkbenchOverlays } from './use-workbench-overlays'
import { WorkbenchAccessDialogs } from './WorkbenchAccessDialogs'

interface WorkbenchDialogsProps {
  readonly root: HostPath
  readonly overlays: ReturnType<typeof useWorkbenchOverlays>
  readonly session: ReturnType<typeof useProjectSession>
  readonly theme: AppTheme
  readonly settings: AppSettings
  readonly terminalPathActivation: ReturnType<typeof useTerminalPathActivation>
  readonly onSelectWorkspace: () => void
  readonly onSaveSettings: (theme: AppTheme, settings: AppSettings) => void
}

/** Composes top-level workbench modal dialogs outside the root shell. */
export function WorkbenchDialogs({
  root,
  overlays,
  session,
  theme,
  settings,
  terminalPathActivation,
  onSelectWorkspace,
  onSaveSettings,
}: WorkbenchDialogsProps): ReactElement {
  return (
    <>
      {overlays.projectPickerOpen ? (
        <SessionDialog
          currentRoot={root}
          suspended={session.prompts.length > 0}
          onCancel={overlays.closeProjectPicker}
          onConnect={session.connectHost}
          onBrowse={session.browseHost}
          folderPicker={session.folderPicker}
          onDisconnect={session.disconnectHost}
          onOpen={session.openHost}
          onOpened={() => (onSelectWorkspace(), overlays.closeProjectPicker())}
        />
      ) : null}
      <WorkbenchAccessDialogs
        open={overlays.settingsOpen}
        theme={theme}
        settings={settings}
        workspaceRoot={root}
        projectRoot={session.activeProject?.registeredRoot}
        initialDestination={overlays.settingsDestination}
        onClose={overlays.closeSettings}
        onSave={onSaveSettings}
      />
      {terminalPathActivation.bareNamePicker ? (
        <TerminalBareNamePickerDialog
          request={terminalPathActivation.bareNamePicker}
          onSelect={terminalPathActivation.selectBareNameMatch}
          onCancel={terminalPathActivation.dismissBareNamePicker}
        />
      ) : null}
      {session.prompts[0] ? (
        <SshPromptDialog
          key={session.prompts[0].id}
          prompt={session.prompts[0]}
          onAnswer={session.answerPrompt}
        />
      ) : null}
    </>
  )
}
