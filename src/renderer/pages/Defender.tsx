import { useEffect, useState } from 'react'
import { zy } from '../api'
import { Badge, Button, Card, Loading, Modal, PageHeader, ScanBar, SectionTitle, Select, Setting, useLoad, useToast } from '../components/ui'

interface Status { engine: boolean; antivirus: boolean; realtime: boolean; tamper: boolean; others: string[]; otherAv: boolean; admin: boolean; byZyro: boolean; until: number; fullOff: boolean; serviceRunning: boolean; byZyroFull: boolean; untilFull: number }

const LENGTHS = [
  { value: '15', label: '15 minutes' },
  { value: '60', label: '1 hour' },
  { value: '240', label: '4 hours' },
  { value: '0', label: 'Until I turn it on' }
]

const RESTART_DELAY = 20

function left(until: number): string {
  const m = Math.max(0, Math.ceil((until - Date.now()) / 60000))
  return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`
}

export function Defender() {
  const toast = useToast()
  const { data: s, loading, error, reload } = useLoad<Status>(() => zy.defender.status())
  const { data: excl, reload: reloadExcl } = useLoad<string[]>(() => zy.defender.exclusions())
  const [length, setLength] = useState('60')
  const [fullLength, setFullLength] = useState('60')
  const [confirm, setConfirm] = useState(false)
  const [confirmFull, setConfirmFull] = useState(false)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [busy, setBusy] = useState(false)
  const [busyFull, setBusyFull] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [countdown, setCountdown] = useState<number | null>(null)
  const [excPath, setExcPath] = useState('')
  const [excBusy, setExcBusy] = useState<string | null>(null)
  const [, tick] = useState(0)

  useEffect(() => {
    const off = window.zyro.on('defender:changed', () => reload())
    const t = setInterval(() => tick((n) => n + 1), 30000)
    return () => { off(); clearInterval(t) }
  }, [])

  useEffect(() => {
    if (countdown === null || countdown <= 0) return
    const t = setTimeout(() => setCountdown((c) => (c ?? 1) - 1), 1000)
    return () => clearTimeout(t)
  }, [countdown])

  async function change(on: boolean) {
    setBusy(true)
    try {
      const r = on ? await zy.defender.enable() : await zy.defender.disable(Number(length))
      if (!r.ok) toast('err', r.reason ?? 'Windows did not accept the change')
      else toast('ok', on ? 'Real-time protection is on' : 'Real-time protection is off')
      window.dispatchEvent(new Event('zyro:changed'))
    } catch (e: any) { toast('err', String(e.message ?? e)) }
    setConfirm(false)
    setBusy(false)
    reload()
  }

  async function changeFull(on: boolean) {
    setBusyFull(true)
    try {
      const r = on ? await zy.defender.enableFull() : await zy.defender.disableFull(Number(fullLength))
      if (!r.ok) toast('err', r.reason ?? 'Windows did not accept the change')
      else if (!on && r.restartNeeded && !r.otherAv) toast('ok', 'Off for now. Restart your PC once to free the memory, and keep in mind Windows may turn it back on by itself since no other antivirus is installed')
      else if (!on && r.restartNeeded) toast('ok', 'Off for now. Restart your PC once to free the memory it used')
      else if (r.restartNeeded) toast('ok', 'Done. Restart your PC for it to start using memory again')
      else toast('ok', on ? 'Windows Defender is on' : 'Windows Defender is off')
      window.dispatchEvent(new Event('zyro:changed'))
    } catch (e: any) { toast('err', String(e.message ?? e)) }
    setConfirmFull(false)
    setBusyFull(false)
    reload()
  }

  async function disableAndRestart() {
    setRestarting(true)
    try {
      const r = await zy.defender.disableFull(Number(fullLength))
      if (!r.ok) { toast('err', r.reason ?? 'Windows did not accept the change'); setRestarting(false); setConfirmRestart(false); return }
      window.dispatchEvent(new Event('zyro:changed'))
      const sched = await zy.system.scheduleRestart(RESTART_DELAY)
      if (!sched.ok) toast('err', sched.reason ?? 'Could not schedule the restart. Restart your PC yourself to free the memory')
      else setCountdown(RESTART_DELAY)
    } catch (e: any) { toast('err', String(e.message ?? e)) }
    setConfirmRestart(false)
    setRestarting(false)
    reload()
  }

  async function cancelScheduledRestart() {
    try { await zy.system.cancelRestart() } catch { /* nothing was pending */ }
    setCountdown(null)
    toast('ok', 'Restart cancelled. Windows Defender stays off for now')
  }

  async function addExclusion() {
    const p = excPath.trim().replace(/^"|"$/g, '')
    if (!p) return
    if ((excl ?? []).some((x) => x.toLowerCase() === p.toLowerCase())) { setExcPath(''); return }
    setExcBusy(p)
    try {
      const r = await zy.defender.addExclusion(p)
      if (!r.ok) toast('err', r.reason ?? 'Could not add the exclusion')
      else { setExcPath(''); reloadExcl() }
    } catch (e: any) { toast('err', String(e.message ?? e)) }
    setExcBusy(null)
  }

  async function removeExclusion(p: string) {
    setExcBusy(p)
    try {
      const r = await zy.defender.removeExclusion(p)
      if (!r.ok) toast('err', r.reason ?? 'Could not remove the exclusion')
      else reloadExcl()
    } catch (e: any) { toast('err', String(e.message ?? e)) }
    setExcBusy(null)
  }

  const external = (s?.others.length ?? 0) > 0
  const off = !!s && !s.realtime
  const fullOff = !!s && s.fullOff

  return (
    <>
      <PageHeader
        title="Windows Defender"
        subtitle="Turn real-time protection off for a while, or turn off the whole Defender service so it stops using RAM in the background, and turn either back on with no other changes left behind"
        actions={<Button variant="ghost" icon="refresh" onClick={reload} busy={loading}>Refresh</Button>}
      />
      <div className="min-h-0 flex-1 overflow-auto pb-2 pr-1">
        <ScanBar active={loading} />
        {countdown !== null && (
          <Card className="mb-2 border-bad/30 bg-bad/10 p-4">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-[14px] font-semibold">{countdown > 0 ? `Restarting in ${countdown}s` : 'Restarting now'}</div>
                <div className="text-[12px] text-mute">Save anything open. This finishes turning off Windows Defender</div>
              </div>
              {countdown > 0 && <Button variant="ghost" onClick={cancelScheduledRestart}>Cancel restart</Button>}
            </div>
          </Card>
        )}
        {error ? <Setting icon="error" title="Could not read the protection status" description={error} /> : !s ? <Loading /> : (
          <>
            <SectionTitle className="!mt-0">Status</SectionTitle>
            <Card className="p-4">
              <div className="flex items-center justify-between gap-4">
                <div className="min-w-0">
                  <div className="text-[14px] font-semibold">Real-time protection</div>
                  <div className="text-[12px] text-mute">
                    {off ? (s.byZyro ? (s.until ? `Turned off by Zyro, back on in ${left(s.until)}` : 'Turned off by Zyro until you turn it on') : 'Off') : 'Windows scans files as they are opened and downloaded'}
                  </div>
                </div>
                <Badge tone={off ? 'high' : 'safe'}>{off ? 'Off' : 'On'}</Badge>
              </div>
              <div className="mt-3 grid grid-cols-3 gap-4">
                <div><div className="text-[12px] text-mute">Tamper Protection</div><div className="text-[14px]">{s.tamper ? 'On' : 'Off'}</div></div>
                <div><div className="text-[12px] text-mute">Background service</div><div className="text-[14px]">{s.serviceRunning ? 'Running' : 'Not running'}</div></div>
                <div><div className="text-[12px] text-mute">Other antivirus</div><div className="truncate text-[14px]">{external ? s.others.join(', ') : 'None'}</div></div>
              </div>
            </Card>

            {fullOff && (
              <Card className="mt-2 border-bad/30 bg-bad/10 p-4">
                <div className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="text-[14px] font-semibold">Windows Defender is fully off</div>
                    <div className="text-[12px] text-mute">No antivirus is protecting this PC{s.untilFull ? `, back on in ${left(s.untilFull)}` : ' until you turn it on'}</div>
                  </div>
                  <Button busy={busyFull} disabled={!s.admin} onClick={() => changeFull(true)}>Turn on now</Button>
                </div>
              </Card>
            )}

            <SectionTitle>{off ? 'Turn it back on' : 'Turn it off'}</SectionTitle>
            <div className="space-y-1">
              {off ? (
                <Setting icon="shield" title="Turn real-time protection on" description="Nothing else was changed, so this puts Windows back exactly as it was" disabled={!s.admin}>
                  {!s.admin && <Badge title="Restart Zyro as administrator to use this">Needs admin</Badge>}
                  <Button busy={busy} disabled={!s.admin} onClick={() => change(true)}>Turn on</Button>
                </Setting>
              ) : s.tamper ? (
                <Setting icon="warning-shield" title="Tamper Protection is on" description="Windows blocks every program from changing protection while it is on. Turn it off in Windows Security, then come back here. Zyro does not work around it">
                  <Button variant="ghost" onClick={() => zy.defender.openSecurity()}>Open Windows Security</Button>
                </Setting>
              ) : (
                <>
                  <Setting icon="alarm-clock" title="How long" description="Protection comes back on by itself when the time is up, even if Zyro was closed in between">
                    <Select value={length} options={LENGTHS} onChange={setLength} />
                  </Setting>
                  <Setting icon="shield" title="Turn real-time protection off" description="Scheduled and manual scans still work. Only the live scanning stops" disabled={!s.admin}>
                    {!s.admin && <Badge title="Restart Zyro as administrator to use this">Needs admin</Badge>}
                    <Button variant="danger" disabled={!s.admin} onClick={() => setConfirm(true)}>Turn off</Button>
                  </Setting>
                </>
              )}
              {external && !off && <Setting icon="info" title="Another antivirus is installed" description={`${s.others.join(', ')} is already doing the live scanning, so Windows Defender is usually switched off by Windows itself`} />}
            </div>

            <SectionTitle>{fullOff ? 'Turn the service back on' : 'Turn off the whole service'}</SectionTitle>
            <div className="space-y-1">
              {fullOff ? (
                <Setting icon="shield" title="Turn Windows Defender on" description="Puts it back exactly as it was. Sometimes a restart is needed before the background process starts running again" disabled={!s.admin}>
                  {!s.admin && <Badge title="Restart Zyro as administrator to use this">Needs admin</Badge>}
                  <Button busy={busyFull} disabled={!s.admin} onClick={() => changeFull(true)}>Turn on</Button>
                </Setting>
              ) : s.tamper ? (
                <Setting icon="warning-shield" title="Tamper Protection is on" description="Windows blocks this change while it is on. Turn it off in Windows Security, then come back here">
                  <Button variant="ghost" onClick={() => zy.defender.openSecurity()}>Open Windows Security</Button>
                </Setting>
              ) : (
                <>
                  <Setting icon="alarm-clock" title="How long" description="Windows Defender comes back on by itself when the time is up, even if Zyro was closed in between">
                    <Select value={fullLength} options={LENGTHS} onChange={setFullLength} />
                  </Setting>
                  <Setting icon="warning-shield" title="Turn off the whole service" description="Stops the background process so it is not using RAM. No antivirus runs at all while this is on" disabled={!s.admin}>
                    {!s.admin && <Badge title="Restart Zyro as administrator to use this">Needs admin</Badge>}
                    <Button variant="ghost" disabled={!s.admin} onClick={() => setConfirmRestart(true)}>Disable and restart now</Button>
                    <Button variant="danger" disabled={!s.admin} onClick={() => setConfirmFull(true)}>Turn off</Button>
                  </Setting>
                  {!external && <Setting icon="info" title="No other antivirus was found" description="Windows turns Microsoft Defender back on by itself when nothing else is protecting the PC, usually at the next restart. That is a Windows safety rule, not something Zyro can or should override" />}
                </>
              )}
            </div>

            <SectionTitle>Tell Defender to skip some folders</SectionTitle>
            <div className="space-y-1">
              <Setting icon="info" title="For a game or project folder that gets scanned a lot" description="Windows stays fully on and protected everywhere else. This only cuts the overhead for the folders you pick, which is the same thing Microsoft itself recommends for games and dev tools" />
              <Setting icon="rocket" title="Add a folder or file" description="In File Explorer, Shift + right-click a folder and choose Copy as path" disabled={!s.admin}>
                {!s.admin && <Badge title="Restart Zyro as administrator to use this">Needs admin</Badge>}
                <input value={excPath} onChange={(e) => setExcPath(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && addExclusion()} placeholder="C:\Games\MyGame" className="w-64" disabled={!s.admin} />
                <Button busy={excBusy === excPath.trim().replace(/^"|"$/g, '')} disabled={!s.admin || !excPath.trim()} onClick={addExclusion}>Add</Button>
              </Setting>
              {(excl ?? []).length === 0 ? <Setting icon="info" title="No exclusions yet" /> : (excl ?? []).map((p) => (
                <Setting key={p} title={p}>
                  <Button variant="ghost" busy={excBusy === p} disabled={!s.admin} onClick={() => removeExclusion(p)}>Remove</Button>
                </Setting>
              ))}
            </div>
          </>
        )}
      </div>
      <Modal
        open={confirm}
        title="Turn off real-time protection?"
        onClose={() => setConfirm(false)}
        actions={<><Button variant="ghost" onClick={() => setConfirm(false)}>Cancel</Button><Button variant="danger" busy={busy} onClick={() => change(false)}>Turn off</Button></>}
      >
        <p>Your PC will not scan files as they open or download while this is off, so a harmful file would not be stopped</p>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-mute">
          <li>Only do this for software and files you trust</li>
          <li>{length === '0' ? 'It stays off until you turn it on here' : `It turns back on by itself in ${LENGTHS.find((l) => l.value === length)?.label}`}</li>
          <li>Nothing else in Windows Security is changed, and turning it on restores the normal state</li>
        </ul>
      </Modal>
      <Modal
        open={confirmFull}
        title="Turn off Windows Defender entirely?"
        onClose={() => setConfirmFull(false)}
        actions={<><Button variant="ghost" onClick={() => setConfirmFull(false)}>Cancel</Button><Button variant="danger" busy={busyFull} onClick={() => changeFull(false)}>Turn it off</Button></>}
      >
        <p>No antivirus will run on this PC while it is off, not even for files you did not choose. Only do this if you are sure, for example for a game or a benchmark on a PC you trust</p>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-mute">
          <li>{fullLength === '0' ? 'It stays off until you turn it on here, or until Windows decides to turn it back on by itself' : `It turns back on by itself in ${LENGTHS.find((l) => l.value === fullLength)?.label}`}</li>
          <li>A banner stays on screen the whole time it is off, with a Turn on button</li>
          <li>Restart your PC once for the memory it used to actually be freed</li>
          {!external && <li>No other antivirus is installed, so Windows is likely to turn this back on by itself anyway, usually at your next restart. Zyro will not fight that</li>}
          <li>Turning it on restores the normal state. Nothing else in Windows Security is changed</li>
        </ul>
      </Modal>
      <Modal
        open={confirmRestart}
        title="Turn off Windows Defender and restart now?"
        onClose={() => setConfirmRestart(false)}
        actions={<><Button variant="ghost" onClick={() => setConfirmRestart(false)}>Cancel</Button><Button variant="danger" busy={restarting} onClick={disableAndRestart}>Turn off and restart</Button></>}
      >
        <p>Save anything open first. Windows Defender turns off now, then your PC restarts in {RESTART_DELAY} seconds so the memory it used is actually freed right away</p>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-mute">
          <li>Close anything unsaved before you confirm</li>
          <li>You get a {RESTART_DELAY}-second countdown with a Cancel button if you change your mind</li>
          {!external && <li>No other antivirus is installed, so Windows may turn Defender back on by itself after the restart anyway</li>}
        </ul>
      </Modal>
    </>
  )
}
