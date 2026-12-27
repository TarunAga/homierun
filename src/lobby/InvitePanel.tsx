import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { inviteLink, type Invite } from './invite'

export function InvitePanel({ invite, origin, disabled, onRotate }: {
  invite: Invite | null, origin: string, disabled: boolean, onRotate: () => void
}) {
  const [image, setImage] = useState<{ link: string, data: string } | null>(null)
  const [message, setMessage] = useState('')
  const link = invite ? inviteLink(origin, invite.inviteToken) : ''

  useEffect(() => {
    let current = true
    setMessage('')
    if (link) {
      // Generated on this phone; the link is never sent to a QR service.
      void QRCode.toDataURL(link, { margin: 3, width: 512 }).then(data => {
        if (current) setImage({ link, data })
      }, () => { if (current) setMessage('Couldn’t draw the QR code. Share the code instead.') })
    }
    return () => { current = false }
  }, [link])

  async function copy(value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value)
      setMessage(label + ' copied.')
    } catch {
      setMessage('Couldn’t copy. Read the code out instead.')
    }
  }

  async function share() {
    try {
      await navigator.share({ title: 'Join my HomieRun game', url: link })
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setMessage('Sharing failed. Copy the link instead.')
    }
  }

  return <section aria-labelledby="lobby-invite">
    <h2 id="lobby-invite">Invite players</h2>
    {invite
      ? <>
        {image?.link === link
          ? <img className="lobby-qr" src={image.data} alt="QR code that opens this lobby’s join page" />
          : <p>Drawing QR code…</p>}
        <p>Scan with a phone camera, or enter this code:</p>
        <p className="lobby-code" data-testid="join-code">{invite.joinCode}</p>
        <div className="lobby-row">
          {typeof navigator.share === 'function' && <button type="button" onClick={() => { void share() }}>Share link</button>}
          <button type="button" onClick={() => { void copy(link, 'Invite link') }}>Copy link</button>
          <button type="button" onClick={() => { void copy(invite.joinCode, 'Code') }}>Copy code</button>
        </div>
        <button type="button" disabled={disabled} onClick={onRotate}>Replace invite</button>
        <p>Replacing it stops the old link, code and QR from working.</p>
      </>
      : <>
        <p>This phone no longer has the invite. Create a new one; any old link or code stops working.</p>
        <button type="button" disabled={disabled} onClick={onRotate}>Create new invite</button>
      </>}
    <p role="status">{message}</p>
  </section>
}
