import { FolderTree, HardDrive, ListOrdered, Minimize2, Send, Server } from 'lucide-react'
import { useState } from 'react'
import { useAppStore } from '../store/useAppStore'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter } from './ui/dialog'
import { Switch } from './ui/switch'

function ReportingPreference({
  change
}: {
  checked: boolean
  disabled: boolean
  change: (checked: boolean) => void
}): React.JSX.Element {
  const availability = window.finchFetch.initialState.reportingAvailability
  const forcedOff = availability === 'do-not-track'
  return (
    <section className="grid gap-2">
      <label className="flex items-center justify-between gap-3 font-medium">
        Send crash reports
        <Switch checked={false} disabled onCheckedChange={change} />
      </label>
      <p className="text-sm text-muted-foreground">
        {forcedOff
          ? 'Your DO_NOT_TRACK setting has turned crash reports off.'
          : availability === 'unconfigured'
            ? 'FinchFetch includes no crash reporting. Nothing is sent anywhere.'
            : 'If something goes wrong, FinchFetch can send a short report so it can be fixed. Your links, files and networks always stay private.'}
      </p>
    </section>
  )
}

async function saveChoice(choice: boolean): Promise<void> {
  await window.finchFetch.updateSettings({ v1ErrorReporting: choice })
  useAppStore.setState({ v1ErrorReporting: choice })
}

export function PrivacyPage(): React.JSX.Element {
  const checked = useAppStore((s) => s.v1ErrorReporting === true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  async function change(choice: boolean): Promise<void> {
    setSaving(true)
    setError(false)
    try {
      await saveChoice(choice)
    } catch {
      setError(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="grid gap-3">
      <h2 className="font-semibold">Privacy</h2>
      <ReportingPreference
        checked={checked}
        disabled={saving}
        change={(choice) => void change(choice)}
      />
      {error && <p role="alert">Couldn’t save this preference. Try again.</p>}
    </div>
  )
}

const FEATURES = [
  {
    icon: Send,
    title: 'Telegram Saved Messages',
    text: 'See every undownloaded file, then queue them all to download one at a time.'
  },
  {
    icon: ListOrdered,
    title: 'A permanent download ledger',
    text: 'Moving or deleting downloaded files never makes FinchFetch fetch them again.'
  },
  {
    icon: FolderTree,
    title: 'Just the files you want',
    text: 'Pick individual files from a torrent instead of the whole folder.'
  },
  {
    icon: Server,
    title: 'Usenet support',
    text: 'Add an NZB file and FinchFetch downloads, repairs and unpacks it.'
  },
  {
    icon: Minimize2,
    title: 'Runs in the background',
    text: 'Close the window and your downloads keep going from the tray.'
  },
  {
    icon: HardDrive,
    title: 'Never run out of space',
    text: 'FinchFetch checks you have room before it starts.'
  }
]

const PAGE_TITLES = ['Welcome to FinchFetch 1.0', 'Private by default']
const LAST_PAGE = PAGE_TITLES.length - 1

export function WelcomeDialog(): React.JSX.Element {
  const availability = window.finchFetch.initialState.reportingAvailability
  const [page, setPage] = useState(0)
  const [choice, setChoice] = useState(availability !== 'do-not-track')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  async function finish(): Promise<void> {
    setSaving(true)
    try {
      await saveChoice(choice)
    } catch {
      setError(true)
      setSaving(false)
    }
  }
  return (
    <Dialog open disablePointerDismissal>
      <DialogContent
        showCloseButton={false}
        className="sm:max-w-xl max-h-[calc(100%-2rem)] overflow-y-auto"
      >
        <DialogTitle>{PAGE_TITLES[page]}</DialogTitle>
        {page === 0 && (
          <>
            <DialogDescription>
              Downloads, queued calmly and remembered permanently.
            </DialogDescription>
            <ul className="grid gap-x-4 gap-y-3 sm:grid-cols-2">
              {FEATURES.map(({ icon: Icon, title, text }) => (
                <li key={title} className="flex items-start gap-3">
                  <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-muted">
                    <Icon aria-hidden className="size-4" />
                  </span>
                  <span className="grid gap-0.5 text-sm">
                    <span className="font-medium">{title}</span>
                    <span className="text-muted-foreground">{text}</span>
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
        {page === LAST_PAGE && (
          <>
            <ReportingPreference checked={choice} disabled={saving} change={setChoice} />
            <p className="text-sm text-muted-foreground">
              FinchFetch also has no automatic updater and sends no analytics. Your settings,
              Telegram session and download ledger stay in its app-data folder on this computer.
            </p>
          </>
        )}
        {error && <p role="alert">Couldn’t save your choice. Try again.</p>}
        <DialogFooter className="items-center">
          <span
            className="mr-auto flex gap-1.5"
            aria-label={`Page ${page + 1} of ${LAST_PAGE + 1}`}
          >
            {PAGE_TITLES.map((title, index) => (
              <span
                key={title}
                className={`size-1.5 rounded-full ${index === page ? 'bg-foreground' : 'bg-muted-foreground/40'}`}
              />
            ))}
          </span>
          {page > 0 && (
            <Button variant="outline" disabled={saving} onClick={() => setPage(page - 1)}>
              Back
            </Button>
          )}
          {page < LAST_PAGE ? (
            <Button onClick={() => setPage(page + 1)}>Next</Button>
          ) : (
            <Button disabled={saving} onClick={() => void finish()}>
              Start downloading
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
