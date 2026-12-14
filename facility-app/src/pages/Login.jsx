import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../context/AuthContext'

export default function Login() {
  const { loginWithPinOnly } = useAuth()
  const navigate = useNavigate()
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const MAX = 4

  const submitPin = useCallback(async (code) => {
    if (code.length < MAX || busy) return
    setBusy(true)
    setError('')
    const { error: err } = await loginWithPinOnly(code)
    setBusy(false)
    if (err) {
      setError('Incorrect PIN')
      setPin('')
    } else {
      navigate('/')
    }
  }, [busy, loginWithPinOnly, navigate])

  const press = useCallback((digit) => {
    if (busy) return
    setError('')
    setPin((prev) => {
      if (prev.length >= MAX) return prev
      const next = prev + digit
      if (next.length === MAX) {
        setTimeout(() => submitPin(next), 60)
      }
      return next
    })
  }, [busy, submitPin])

  const backspace = useCallback(() => {
    if (busy) return
    setError('')
    setPin((p) => p.slice(0, -1))
  }, [busy])

  useEffect(() => {
    function onKeyDown(e) {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (/^[0-9]$/.test(e.key)) {
        e.preventDefault()
        press(e.key)
      } else if (e.key === 'Backspace') {
        e.preventDefault()
        backspace()
      } else if (e.key === 'Enter' && pin.length === MAX) {
        e.preventDefault()
        submitPin(pin)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [press, backspace, submitPin, pin])

  const keys = ['1', '2', '3', '4', '5', '6', '7', '8', '9']

  return (
    <div className="pin-screen">
      <div className="pin-card">
        <div className="pin-lock"><i className="ti ti-lock" aria-hidden="true" /></div>
        <p className="pin-title">Technician Access</p>
        <p className="pin-sub">Enter your 4-digit PIN to continue</p>

        <div className="pin-dots" aria-label={`${pin.length} of ${MAX} digits entered`}>
          {Array.from({ length: MAX }).map((_, i) => (
            <span key={i} className={'pin-dot' + (i < pin.length ? ' filled' : '')} />
          ))}
        </div>

        {error && <p className="pin-error" role="alert">{error}</p>}

        <div className="pin-grid">
          {keys.map((k) => (
            <button key={k} type="button" className="pin-key" onClick={() => press(k)} disabled={busy}>{k}</button>
          ))}
          <button type="button" className="pin-key pin-key-back" onClick={backspace} disabled={busy} aria-label="Delete">
            <i className="ti ti-backspace" aria-hidden="true" />
          </button>
          <button type="button" className="pin-key" onClick={() => press('0')} disabled={busy}>0</button>
          <button type="button" className="pin-key pin-key-ok" onClick={() => submitPin(pin)} disabled={busy || pin.length < MAX}>
            {busy ? '…' : 'OK'}
          </button>
        </div>
      </div>
    </div>
  )
}
