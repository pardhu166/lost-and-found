import { useEffect, useMemo, useRef, useState } from 'react'
import { Circle, CircleMarker, MapContainer, Polyline, TileLayer, Tooltip, useMap, useMapEvents } from 'react-leaflet'
import { Activity, ArrowDownRight, ArrowLeft, ArrowRight, Bell, Bot, Check, CheckCircle2, Clock3, Compass, ImagePlus, LocateFixed, LogIn, LogOut, Mail, MapPin, Plus, Search, Send, ShieldCheck, Sparkles, UserRound, X } from 'lucide-react'
import 'leaflet/dist/leaflet.css'
import './detective.css'
import './onboarding.css'
import './agent.css'
import './radar.css'
import './dark-theme.css'
import './assistant-panel.css'
import './assistant-blue.css'

const DEFAULT_LOCATION = [47.6097, -122.3422]
const TRACKED_REQUESTS_KEY = 'detectiveTrackedRequests'
const VERIFIED_MATCHES_KEY = 'detectiveVerifiedMatches'

function readLocalList(key) {
  try {
    const value = JSON.parse(localStorage.getItem(key) ?? '[]')
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

function localDateTime() {
  const now = new Date(Date.now() - new Date().getTimezoneOffset() * 60000)
  return now.toISOString().slice(0, 16)
}

function relativeDate(value) {
  const days = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 86400000))
  return days === 0 ? 'Today' : days === 1 ? 'Yesterday' : `${days} days ago`
}

function MapClick({ onPick }) {
  useMapEvents({ click: (event) => onPick?.([event.latlng.lat, event.latlng.lng]) })
  return null
}

function RecenterMap({ location }) {
  const map = useMap()
  useEffect(() => {
    if (location) map.setView(location)
  }, [location, map])
  return null
}

function LocationMap({ location, onPick, markers = [], matches = [], radiusMeters = 0, fitMarkers = false, className = '' }) {
  return <MapContainer center={location || DEFAULT_LOCATION} zoom={14} scrollWheelZoom={false} className={`leaflet-map ${className}`}>
    <TileLayer attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
    {fitMarkers ? <FitRadar markers={markers} /> : <RecenterMap location={location} />}
    <MapClick onPick={onPick} />
    {location && radiusMeters > 0 && <Circle center={location} radius={radiusMeters} pathOptions={{ color: '#06b6d4', fillColor: '#3b82f6', fillOpacity: 0.13, weight: 2, dashArray: '6 6' }} />}
    {matches.map((match) => <Polyline key={match.id} positions={[[match.lost.latitude, match.lost.longitude], [match.found.latitude, match.found.longitude]]} pathOptions={{ color: '#4d765d', weight: 2, opacity: 0.85, dashArray: '7 8' }} />)}
    {location && <CircleMarker center={location} radius={8} pathOptions={{ color: '#06b6d4', fillColor: '#3b82f6', fillOpacity: 0.9, weight: 3 }} />}
    {markers.map((item) => <CircleMarker key={item.id} center={[item.latitude, item.longitude]} radius={7} pathOptions={{ color: item.type === 'found' ? '#3d7563' : '#f2523b', fillColor: item.type === 'found' ? '#70ae91' : '#f2523b', fillOpacity: 0.92, weight: 2 }}><Tooltip>{item.title} · {item.type === 'found' ? 'Found' : 'Lost'}</Tooltip></CircleMarker>)}
  </MapContainer>
}

function FitRadar({ markers }) {
  const map = useMap()
  useEffect(() => {
    if (!markers.length) return
    const points = markers.map((item) => [item.latitude, item.longitude])
    if (points.length === 1) map.setView(points[0], 14)
    else map.fitBounds(points, { padding: [28, 28], maxZoom: 14 })
  }, [markers, map])
  return null
}

function AreaRadarMap({ items, matches }) {
  return <section className="view-section radar-section"><div className="section-heading"><div><p className="eyebrow">LIVE SEARCH AREA</p><h2>Area Radar Map</h2><p className="radar-subtitle">{items.length} active reports · {matches.length} matched connections</p></div><div className="map-legend"><span><i className="legend-dot lost-dot" />Lost</span><span><i className="legend-dot found-dot" />Found</span><span><i className="radar-line-key" />Matched</span></div></div><LocationMap location={null} markers={items} matches={matches} fitMarkers className="large-map radar-map" /><p className="map-caption"><MapPin size={14} /> Pins show active reports. Dashed lines connect possible matches.</p></section>
}

function App() {
  const [items, setItems] = useState([])
  const [matches, setMatches] = useState([])
  const [view, setView] = useState('home')
  const [filter, setFilter] = useState('all')
  const [reportOpen, setReportOpen] = useState(false)
  const [reportType, setReportType] = useState('lost')
  const [authSession, setAuthSession] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('detectiveAuthSession') ?? 'null')
    } catch {
      return null
    }
  })
  const [authOpen, setAuthOpen] = useState(false)
  const [pendingAuthAction, setPendingAuthAction] = useState(null)
    const [reportGuide, setReportGuide] = useState(null)
    const [assistantOpen, setAssistantOpen] = useState(false)
    const [assistantTab, setAssistantTab] = useState('activity')
    const [agentEvents, setAgentEvents] = useState([])
    const [geminiConfigured, setGeminiConfigured] = useState(false)
  const [claimMatch, setClaimMatch] = useState(null)
  const [trackedRequests, setTrackedRequests] = useState(() => readLocalList(TRACKED_REQUESTS_KEY))
  const [verifiedMatches, setVerifiedMatches] = useState(() => readLocalList(VERIFIED_MATCHES_KEY))
  const [notifications, setNotifications] = useState([])
  const [notificationOpen, setNotificationOpen] = useState(false)
  const [handoverToken, setHandoverToken] = useState(() => new URLSearchParams(window.location.search).get('handover'))
  const [notice, setNotice] = useState('')
  const [server, setServer] = useState('loading')
  const [today] = useState(() => new Intl.DateTimeFormat('en-US', { weekday: 'short', month: 'short', day: 'numeric' }).format(new Date()).toUpperCase())

  async function loadCases() {
    try {
      const responses = await Promise.all([fetch('/api/items'), fetch('/api/matches')])
      if (responses.some((response) => !response.ok)) throw new Error('API unavailable')
      const [itemData, matchData] = await Promise.all(responses.map((response) => response.json()))
      setItems(itemData)
      setMatches(matchData)
      setServer('online')
    } catch {
      setServer('offline')
    }
  }

  function openReport(type = 'lost', guide = null) {
    if (!authSession?.token) {
      setPendingAuthAction({ kind: 'report', type, guide })
      setAuthOpen(true)
      return
    }
    setReportType(type)
    setReportGuide(guide)
    setReportOpen(true)
  }

  function openClaim(match) {
    if (!authSession?.token) {
      setPendingAuthAction({ kind: 'claim', match })
      setAuthOpen(true)
      return
    }
    setClaimMatch(match)
  }

  function openAuthModal() {
    setPendingAuthAction(null)
    setAuthOpen(true)
  }

  function completeSignIn(session) {
    setAuthSession(session)
    localStorage.setItem('detectiveAuthSession', JSON.stringify(session))
    setAuthOpen(false)
    const pending = pendingAuthAction
    setPendingAuthAction(null)
    if (pending?.kind === 'report') {
      setReportType(pending.type)
      setReportGuide(pending.guide)
      setReportOpen(true)
    } else if (pending?.kind === 'claim') {
      setClaimMatch(pending.match)
    }
  }

  function signOut() {
    localStorage.removeItem('detectiveAuthSession')
    setAuthSession(null)
    setAuthOpen(false)
    setPendingAuthAction(null)
    setReportOpen(false)
    setReportGuide(null)
    setClaimMatch(null)
    setNotificationOpen(false)
    setNotice('Logged out successfully')
  }

  function rememberRequest(item, email) {
    const next = [{ id: item.id, type: item.type, email }, ...trackedRequests.filter((request) => request.id !== item.id)]
    setTrackedRequests(next)
    localStorage.setItem(TRACKED_REQUESTS_KEY, JSON.stringify(next))
    setView('home')
  }

  function rememberVerifiedMatch(matchId) {
    const next = [...new Set([...verifiedMatches, matchId])]
    setVerifiedMatches(next)
    localStorage.setItem(VERIFIED_MATCHES_KEY, JSON.stringify(next))
  }

  useEffect(() => {
    let active = true
    Promise.all([fetch('/api/items'), fetch('/api/matches')])
      .then(async (responses) => {
        if (responses.some((response) => !response.ok)) throw new Error('API unavailable')
        return Promise.all(responses.map((response) => response.json()))
      })
      .then(([itemData, matchData]) => {
        if (!active) return
        setItems(itemData)
        setMatches(matchData)
        setServer('online')
      })
      .catch(() => {
        if (active) setServer('offline')
      })
    return () => { active = false }
  }, [])
    useEffect(() => {
      if (!authSession?.token) return undefined
      let active = true
      fetch('/api/auth/me', { headers: { Authorization: `Bearer ${authSession.token}` } })
        .then(async (response) => {
          if (!response.ok) throw new Error('Session expired')
          return response.json()
        })
        .then((result) => {
          if (active) setAuthSession((current) => current ? { ...current, user: result.user } : null)
        })
        .catch(() => {
          if (!active) return
          localStorage.removeItem('detectiveAuthSession')
          setAuthSession(null)
        })
      return () => { active = false }
    }, [authSession?.token])
  useEffect(() => {
    const emails = [...new Set(trackedRequests.map((request) => request.email?.trim().toLowerCase()).filter(Boolean))]
    if (!emails.length) return undefined
    let active = true
    const refreshNotifications = async () => {
      try {
        const [responses, matchesResponse] = await Promise.all([
          Promise.all(emails.map((email) => fetch(`/api/notifications?email=${encodeURIComponent(email)}`))),
          fetch('/api/matches'),
        ])
        if (responses.some((response) => !response.ok) || !matchesResponse.ok) return
        const [notificationRows, refreshedMatches] = await Promise.all([
          Promise.all(responses.map((response) => response.json())),
          matchesResponse.json(),
        ])
        if (active) {
          setNotifications(notificationRows.flat())
          setMatches(refreshedMatches)
        }
      } catch {
        // Keep the last known notifications while the API is reconnecting.
      }
    }
    refreshNotifications()
    const interval = window.setInterval(refreshNotifications, 12000)
    return () => { active = false; window.clearInterval(interval) }
  }, [trackedRequests])
    useEffect(() => {
      if (!assistantOpen) return undefined
      let active = true
      const refreshAgentEvents = async () => {
        try {
          const response = await fetch('/api/agent/events')
          if (!response.ok) return
          const result = await response.json()
          if (!active) return
          setAgentEvents(result.events ?? [])
          setGeminiConfigured(Boolean(result.geminiConfigured))
        } catch {
          if (active) setGeminiConfigured(false)
        }
      }
      refreshAgentEvents()
      const interval = window.setInterval(refreshAgentEvents, 2500)
      return () => { active = false; window.clearInterval(interval) }
    }, [assistantOpen])
  useEffect(() => {
    if (!notice) return undefined
    const timer = window.setTimeout(() => setNotice(''), 4800)
    return () => window.clearTimeout(timer)
  }, [notice])

  const visibleMatches = useMemo(() => matches.filter((match) => filter === 'all' || match[filter]), [filter, matches])
  const visibleItems = items.filter((item) => filter === 'all' || item.type === filter)
  const lostCount = items.filter((item) => item.type === 'lost').length
  const foundCount = items.filter((item) => item.type === 'found').length
  const unreadNotifications = notifications.filter((notification) => !notification.readAt).length
  const pendingClaims = trackedRequests.flatMap((request) => {
    if (!authSession?.user?.email || request.type !== 'lost' || request.email?.toLowerCase() !== authSession.user.email.toLowerCase()) return []
    const item = items.find((entry) => entry.id === request.id)
    const match = matches.find((entry) => entry.lost.id === request.id)
    return item && match && !verifiedMatches.includes(match.id) ? [{ item, match }] : []
  })

  async function openNotification(notification) {
    setNotificationOpen(false)
    const email = trackedRequests.find((request) => request.id === notification.itemId)?.email
    if (email) {
      fetch(`/api/notifications/${notification.id}/read`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email }),
      }).catch(() => {})
      setNotifications((current) => current.map((entry) => entry.id === notification.id ? { ...entry, readAt: new Date().toISOString() } : entry))
    }
    let match = matches.find((entry) => entry.id === notification.matchId)
    if (!match) {
      try {
        const response = await fetch('/api/matches')
        if (response.ok) {
          const currentMatches = await response.json()
          setMatches(currentMatches)
          match = currentMatches.find((entry) => entry.id === notification.matchId)
        }
      } catch {
        setNotice('Could not load this match. Check your connection and try again.')
        return
      }
    }
    if (!match) {
      setNotice('This match is no longer available.')
      return
    }
    if (notification.itemId === match.lost.id) openClaim(match)
    else {
      setView('board')
      setNotice('A possible owner match is ready. Sign in to verify your email and claim it.')
    }
  }
  return <div className="detective-app">
    <header className="topbar">
      <a className="brand" href="#top" aria-label="Lost and Found Detective home"><span className="brand-mark"><Search size={18} /><i /></span><span className="brand-name">LOST<span>&</span>FOUND<span className="brand-dot">.</span></span><span className="brand-edition">DETECTIVE CLUB</span></a>
      <nav className="main-nav" aria-label="Main navigation">
        <button className={view === 'home' ? 'nav-link active' : 'nav-link'} onClick={() => setView('home')}>Start here</button>
        <button className={view === 'board' ? 'nav-link active' : 'nav-link'} onClick={() => setView('board')}>Case board</button>
        <button className={view === 'map' ? 'nav-link active' : 'nav-link'} onClick={() => setView('map')}>Area Radar Map</button>
        <button className={view === 'reports' ? 'nav-link active' : 'nav-link'} onClick={() => setView('reports')}>All reports <span className="nav-count">{items.length}</span></button>
        <button className={assistantOpen ? 'nav-link assistant-nav active' : 'nav-link assistant-nav'} onClick={() => { setAssistantTab('activity'); setAssistantOpen(true) }}><Bot size={14} />AI Assistant</button>
      </nav>
      <div className="top-actions"><span className={`server-status ${server}`}><i />{server === 'online' ? 'LIVE CASES' : server === 'loading' ? 'CONNECTING' : 'SERVER OFFLINE'}</span><div className="notification-wrap"><button className="notification-trigger" aria-label={`${unreadNotifications} unread notifications`} onClick={() => setNotificationOpen((open) => !open)}><Bell size={16} />{unreadNotifications > 0 && <span>{unreadNotifications}</span>}</button>{notificationOpen && <div className="notification-menu"><div className="notification-menu-heading"><strong>Match updates</strong><span>{unreadNotifications} new</span></div>{notifications.length ? notifications.map((notification) => <article key={notification.id} className={notification.readAt ? 'notification-row read' : 'notification-row'}><p>{notification.message}</p><button onClick={() => openNotification(notification)}>{notification.itemId === matches.find((match) => match.id === notification.matchId)?.lost.id ? 'Verify claim by email' : 'Review match'} <ArrowRight size={13} /></button></article>) : <p className="notification-empty">New match alerts for your tracked requests will appear here.</p>}</div>}</div>{authSession?.token ? <div className="header-account"><span className="header-email" title={authSession.user?.email}><UserRound size={14} /><span>{authSession.user?.email}</span></span><button className="header-logout" onClick={signOut}><LogOut size={14} /><span>Log Out</span></button></div> : <button className="header-login" onClick={openAuthModal}><LogIn size={15} />Log In</button>}<button className="report-button" onClick={() => openReport()}><Plus size={16} />File a report</button></div>
    </header>

    <main id="top" className="page-content">
      <div className="page-kicker"><span>FIELD OFFICE 01</span><i />SEATTLE, WA<span className="kicker-date">{today}</span></div>
      <section className="welcome-row"><div><p className="eyebrow"><i /> THE NEIGHBORHOOD CASE BOARD</p><h1>Every clue<br className="mobile-break" /> <em>brings it closer.</em></h1></div><div className="welcome-aside"><p>Good things find their way home.<br />Let’s help them along.</p><button className="text-action" onClick={() => openReport()}>Add a case <ArrowDownRight size={15} /></button></div></section>
      <section className="stats-strip" aria-label="Case board summary">
        <Stat value={lostCount} label="LOST ITEMS" color="lost" /><Stat value={foundCount} label="FOUND NEARBY" color="found" /><Stat value={matches.length} label="POSSIBLE LEADS" color="lead" />
        <span className="stat-note"><i /> Updated just now</span>
      </section>

      {view === 'home' ? <HomeLanding
        trackedRequests={trackedRequests}
        verifiedMatches={verifiedMatches}
        authEmail={authSession?.user?.email}
        items={items}
        matches={matches}
        onReport={openReport}
        onClaim={openClaim}
        onRemove={(id) => {
          const next = trackedRequests.filter((request) => request.id !== id)
          setTrackedRequests(next)
          localStorage.setItem(TRACKED_REQUESTS_KEY, JSON.stringify(next))
        }}
        onOpenBoard={() => setView('board')}
      /> : view === 'map' ? <AreaRadarMap items={items} matches={matches} />
        : view === 'reports' ? <section className="view-section"><div className="section-heading"><div><p className="eyebrow">OPEN INVESTIGATIONS</p><h2>Recent reports</h2></div><FilterTabs filter={filter} setFilter={setFilter} /></div><div className="report-grid">{visibleItems.map((item) => <ReportCard key={item.id} item={item} />)}{!visibleItems.length && <EmptyState onReport={() => setReportOpen(true)} />}</div></section>
          : <div className="dashboard-grid">
            <section className="leads-section"><div className="section-heading"><div><p className="eyebrow">THE DETECTIVE’S SHORTLIST</p><h2>Promising leads <span className="heading-count">{String(visibleMatches.length).padStart(2, '0')}</span></h2></div><FilterTabs filter={filter} setFilter={setFilter} /></div>
              <div className="lead-list">{visibleMatches.map((match, index) => <LeadCard key={match.id} match={match} index={index} onClaim={() => openClaim(match)} />)}{!visibleMatches.length && <EmptyState onReport={() => setReportOpen(true)} />}</div>
              <button className="browse-link" onClick={() => setView('reports')}>Browse all reports <ArrowRight size={15} /></button>
            </section>
            <aside className="sidebar"><div className="dispatch-card"><div className="dispatch-top"><span className="dispatch-icon"><Compass size={17} /></span><span className="dispatch-label">AREA DISPATCH</span><button onClick={() => setView('map')} aria-label="Open neighborhood map"><ArrowDownRight size={16} /></button></div><h3>Downtown<br /><em>& nearby</em></h3><div className="mini-map-wrap"><LocationMap location={DEFAULT_LOCATION} markers={items} className="mini-map" /><span className="map-coordinate">47°36'35"N</span></div><div className="dispatch-foot"><span><i className="legend-dot lost-dot" />{lostCount} lost</span><span><i className="legend-dot found-dot" />{foundCount} found</span><button onClick={() => setView('map')}>Explore map <ArrowRight size={13} /></button></div></div>
              <div className="tip-card"><div className="tip-head"><span>FIELD NOTE 004</span><Sparkles size={14} /></div><p>Remember one small detail others might miss? That’s often the clue that brings a case home.</p><i /></div><div className="privacy-note"><ShieldCheck size={16} /><span>Owner-only details stay private until a claim is verified.</span></div></aside>
          </div>}
      <footer className="page-footer"><span>LOST & FOUND DETECTIVE CLUB</span><span>GOOD NEIGHBORS. GOOD EYES.</span></footer>
    </main>
    {authOpen && <AuthModal onClose={() => { setAuthOpen(false); setPendingAuthAction(null) }} onAuthenticated={completeSignIn} onNotice={setNotice} />}
    {reportOpen && <ReportModal initialType={reportType} initialGuide={reportGuide} currentUser={authSession.user} onClose={() => { setReportOpen(false); setReportGuide(null) }} onCreated={({ item, message, reporterEmail }) => { rememberRequest(item, reporterEmail); setReportOpen(false); setReportGuide(null); setNotice(message); loadCases() }} />}
    {claimMatch && <ClaimModal match={claimMatch} session={authSession} onClose={() => setClaimMatch(null)} onNotice={setNotice} onVerified={rememberVerifiedMatch} />}
    {handoverToken && <HandoverModal token={handoverToken} onClose={() => { setHandoverToken(null); window.history.replaceState({}, '', window.location.pathname) }} />}
    {assistantOpen && <AssistantPanel
      activeTab={assistantTab}
      setActiveTab={setAssistantTab}
      events={agentEvents}
      geminiConfigured={geminiConfigured}
      pendingClaims={pendingClaims}
      authEmail={authSession?.user?.email}
      onLogin={openAuthModal}
      onSignOut={signOut}
      onClose={() => setAssistantOpen(false)}
      onOpenClaim={(match) => { setAssistantOpen(false); openClaim(match) }}
      onStartReport={(type, guide) => { setAssistantOpen(false); openReport(type, guide) }}
    />}
    {!assistantOpen && <button className="assistant-fab" aria-label="Open AI Detective Assistant" title="AI Detective Assistant" onClick={() => { setAssistantTab('activity'); setAssistantOpen(true) }}><Bot size={25} /><Sparkles className="assistant-fab-sparkle" size={12} /><span className="assistant-live-dot" aria-label="Live status" />{unreadNotifications > 0 && <span className="assistant-unread-badge" aria-label={`${unreadNotifications} unread matches`}>{unreadNotifications > 9 ? '9+' : unreadNotifications}</span>}</button>}
    {notice && <div className="toast" role="status"><CheckCircle2 size={18} />{notice}<button onClick={() => setNotice('')} aria-label="Dismiss"><X size={15} /></button></div>}
  </div>
}

function HomeLanding({ trackedRequests, verifiedMatches, authEmail, items, matches, onReport, onClaim, onRemove, onOpenBoard }) {
  const requests = trackedRequests.map((request) => {
    const item = items.find((candidate) => candidate.id === request.id)
    if (!item) return { ...request, item: null, match: null, verified: false, stage: 0 }
    const match = matches.find((candidate) => candidate.lost.id === item.id || candidate.found.id === item.id)
    const verified = Boolean(match && verifiedMatches.includes(match.id))
    const ownsRequest = Boolean(authEmail && request.email?.toLowerCase() === authEmail.toLowerCase())
    const ownerCheckApplies = item.type === 'lost'
    return { ...request, item, match, verified, ownerCheckApplies, ownsRequest, stage: verified ? 3 : match && ownerCheckApplies ? 2 : 1 }
  })

  return <div className="home-landing">
    <section className="landing-intro">
      <div className="landing-heading"><p className="eyebrow">A LITTLE HELP GOES A LONG WAY</p><h2>What brings you<br /><em>to the board?</em></h2><p>Start with what you know. We’ll help with the rest.</p></div>
      <div className="action-cards">
        <button className="action-card lost-action" onClick={() => onReport('lost')}>
          <span className="action-icon"><Search size={22} /></span><span className="action-label">START A LOST REPORT</span><strong>I Lost<br />Something</strong><span className="action-description">Tell us what went missing and where you last saw it.</span><span className="action-link">Find my item <ArrowRight size={16} /></span>
        </button>
        <button className="action-card found-action" onClick={() => onReport('found')}>
          <span className="action-icon"><MapPin size={22} /></span><span className="action-label">START A FOUND REPORT</span><strong>I Found<br />Something</strong><span className="action-description">Help an item find its owner. We’ll keep your clues private.</span><span className="action-link">Help it get home <ArrowRight size={16} /></span>
        </button>
      </div>
    </section>

    <section className="how-it-works">
      <div className="how-heading"><p className="eyebrow">THE SHORT VERSION</p><h2>How it works</h2><span>Three steps. One good turn.</span></div>
      <ol className="how-steps">
        <li><span className="how-number">01</span><div><strong>File a request</strong><p>Add a photo, a few details, and the last-seen spot.</p></div></li>
        <li><span className="how-number">02</span><div><strong>We look for clues</strong><p>AI checks item details, timing, and nearby locations.</p></div></li>
        <li><span className="how-number">03</span><div><strong>Confirm & hand over</strong><p>Verify your email, then coordinate a return.</p></div></li>
      </ol>
    </section>

    <section className="request-tracker" aria-labelledby="tracker-title">
      <div className="tracker-heading"><div><p className="eyebrow">YOUR CASES, IN ONE PLACE</p><h2 id="tracker-title">Track a request <span>{String(requests.length).padStart(2, '0')}</span></h2></div><button className="tracker-refresh" onClick={onOpenBoard}>Browse case board <ArrowRight size={14} /></button></div>
      {requests.length === 0 ? <div className="tracker-empty"><span><Compass size={18} /></span><div><strong>Your requests will show up here.</strong><p>File a Lost or Found report to start tracking its progress.</p></div></div> : <div className="tracked-list">{requests.map((request) => <article className="tracked-card" key={request.id}>
        <div className="tracked-case-head"><div className="tracked-item-summary"><span className={`tracked-type ${request.type}`}>{request.type === 'lost' ? 'LOST' : 'FOUND'}</span><div><h3>{request.item?.title ?? 'Loading your request…'}</h3><span>{request.item ? `Filed ${relativeDate(request.item.createdAt)}` : 'Checking case status'}</span></div></div><button className="remove-tracked" aria-label="Remove from my tracker" onClick={() => onRemove(request.id)}><X size={15} /></button></div>
        <ol className="status-steps">{['Logged', 'AI Matching', 'Email Confirmation', 'Handover QR'].map((label, index) => <li key={label} className={index < request.stage ? 'complete' : index === request.stage ? 'current' : 'upcoming'}><span className="status-step-dot">{index < request.stage ? <Check size={12} /> : index + 1}</span><span className="status-step-label">{label}</span></li>)}</ol>
        <div className="tracked-case-foot"><p>{request.verified ? 'Email verified. Your handover pass was generated.' : request.match && request.ownerCheckApplies ? 'A possible match is ready. Verify your email to unlock the finder’s contact.' : request.match ? 'A possible owner match is ready. The claimant verifies their email.' : request.item ? 'We’re comparing your report with nearby cases. We’ll update this tracker when a lead appears.' : 'Your case status will appear here shortly.'}</p>{request.match && request.ownerCheckApplies && !request.verified && <button className="tracker-cta" onClick={() => onClaim(request.match)}>{request.ownsRequest ? 'Verify claim by email' : 'Sign in to verify claim'} <ArrowRight size={15} /></button>}{request.item?.emailAlerts !== false && <span className="alert-preference"><Mail size={12} /> Email updates enabled</span>}</div>
      </article>)}</div>}
      <p className="tracker-note">This browser remembers your tracked requests. Email alert preferences are saved with each report.</p>
    </section>

    {matches.length > 0 && <section className="home-leads"><div><p className="eyebrow">NEW IN THE NEIGHBORHOOD</p><h2>Possible matches</h2></div><div className="home-lead-list">{matches.slice(0, 2).map((match, index) => <LeadCard key={match.id} match={match} index={index} onClaim={() => onClaim(match)} />)}</div></section>}
  </div>
}

function Stat({ value, label, color }) {
  return <div className="stat-item"><span className="stat-number">{String(value).padStart(2, '0')}</span><span className="stat-label">{label}</span><i className={`stat-mark ${color}`} /></div>
}

function FilterTabs({ filter, setFilter }) {
  return <div className="filter-tabs" role="group" aria-label="Filter cases">{[['all', 'All'], ['lost', 'Lost'], ['found', 'Found']].map(([value, label]) => <button key={value} className={filter === value ? 'selected' : ''} onClick={() => setFilter(value)}>{label}</button>)}</div>
}

function LeadCard({ match, index, onClaim }) {
  const lost = match.lost
  const found = match.found
  return <article className="lead-card" style={{ '--card-index': index }}>
    <div className="lead-card-top"><div className="lead-id"><span>CASE</span>#{String(match.id).slice(0, 5).toUpperCase()}</div><span className="match-score"><Sparkles size={13} /> {match.score}% MATCH</span></div>
    <div className="match-comparison"><CaseSide item={lost} /><div className="match-connector"><span><ArrowRight size={15} /></span><i /></div><CaseSide item={found} /></div>
    <div className="lead-card-bottom"><div className="lead-location"><MapPin size={14} /><span>{distanceLabel(lost, found)} apart</span><b>·</b><span>Found after lost</span></div><button className="claim-button" onClick={onClaim}>Investigate lead <ArrowRight size={14} /></button></div>
  </article>
}

function CaseSide({ item }) {
  return <div className={`case-side ${item.type}-side`}><div className="case-image-wrap"><img src={item.imagePath} alt={item.title} /><span className={`type-tag ${item.type}-tag`}>{item.type.toUpperCase()}</span></div><div className="case-copy"><span className="case-date"><Clock3 size={12} /> {relativeDate(item.happenedAt)}</span><h3>{item.title}</h3><p>{item.description}</p></div></div>
}

function distanceLabel(first, second) {
  const latitude = (first.latitude - second.latitude) * 111
  const longitude = (first.longitude - second.longitude) * 76
  const distance = Math.sqrt(latitude ** 2 + longitude ** 2)
  return distance < 1 ? `${Math.max(50, Math.round(distance * 100) * 10)} m` : `${distance.toFixed(1)} km`
}

function ReportCard({ item }) {
  return <article className="report-card"><div className="report-image"><img src={item.imagePath} alt={item.title} /><span className={`type-tag ${item.type}-tag`}>{item.type.toUpperCase()}</span></div><div className="report-card-body"><span className="case-date"><Clock3 size={12} /> {relativeDate(item.happenedAt)}</span><h3>{item.title}</h3><p>{item.description}</p><div className="report-location"><MapPin size={13} /> {item.latitude.toFixed(3)}, {item.longitude.toFixed(3)}</div></div></article>
}

function EmptyState({ onReport }) {
  return <div className="empty-state"><span><Search size={19} /></span><h3>No leads on the board yet.</h3><p>Start a case and we’ll look for nearby matches.</p><button className="claim-button" onClick={onReport}>File the first report <ArrowRight size={14} /></button></div>
}

function ReportModal({ initialType, initialGuide, currentUser, onClose, onCreated }) {
  const [step, setStep] = useState(1)
  const [type] = useState(initialType)
  const [location, setLocation] = useState(DEFAULT_LOCATION)
  const [locationQuery, setLocationQuery] = useState('')
  const [placeResults, setPlaceResults] = useState([])
  const [searchingPlaces, setSearchingPlaces] = useState(false)
  const [form, setForm] = useState(() => ({ title: initialGuide?.suggestedTitle ?? '', description: initialGuide?.suggestedDescription ?? '', happenedAt: localDateTime(), reporterName: '', reporterEmail: currentUser?.user?.email ?? '', emailAlerts: true }))
  const [image, setImage] = useState(initialGuide?.image ?? null)
  const [preview, setPreview] = useState(() => initialGuide?.image ? URL.createObjectURL(initialGuide.image) : '')
  const [suggestions, setSuggestions] = useState(initialGuide ?? null)
  const [suggestionState, setSuggestionState] = useState('idle')
  const guideSequence = useRef(0)
  const aiDraftId = useRef(initialGuide?.draftId ?? '')
  const [busy, setBusy] = useState(false)
  const [locating, setLocating] = useState(false)
  const [error, setError] = useState('')

  function updateField(key, value) {
    setForm((current) => ({ ...current, [key]: value }))
  }

  function chooseImage(event) {
    const file = event.target.files?.[0]
    if (!file) return
    setImage(file)
    setPreview(URL.createObjectURL(file))
    setSuggestions(null)
  }

  useEffect(() => {
    if (initialGuide?.draftId || step !== 1 || (!image && form.description.trim().length < 5)) return undefined
    const requestId = ++guideSequence.current
    const timer = window.setTimeout(async () => {
      setSuggestionState('working')
      const requestFields = {
        type,
        description: form.description,
        ...(aiDraftId.current ? { draftId: aiDraftId.current } : {}),
      }
      const options = image
        ? (() => {
          const body = new FormData()
          for (const [key, value] of Object.entries(requestFields)) body.append(key, value)
          body.append('image', image)
          return { method: 'POST', body }
        })()
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(requestFields) }
      try {
        const response = await fetch('/api/ai/guide', options)
        const result = await response.json()
        if (!response.ok) throw new Error(result.error || 'Suggestions are unavailable.')
        if (requestId !== guideSequence.current) return
        aiDraftId.current = result.draftId
        setSuggestions(result)
        setSuggestionState('ready')
        setForm((current) => ({ ...current, title: current.title || result.suggestedTitle }))
      } catch (guideError) {
        if (requestId === guideSequence.current) setSuggestionState(responseMessage(guideError.message))
      }
    }, image ? 0 : 650)
    return () => window.clearTimeout(timer)
  }, [step, image, form.description, type, initialGuide])

  function useCurrentLocation() {
    if (!navigator.geolocation) {
      setError('Location access is not available in this browser. You can still drop a pin on the map.')
      return
    }
    setLocating(true)
    setError('')
    navigator.geolocation.getCurrentPosition(
      (position) => {
        setLocation([position.coords.latitude, position.coords.longitude])
        setLocating(false)
      },
      () => {
        setError('Could not access your location. Allow location access or drop a pin on the map.')
        setLocating(false)
      },
      { enableHighAccuracy: true, timeout: 10000 },
    )
  }

  async function searchPlaces() {
    const query = locationQuery.trim()
    if (query.length < 3) return setError('Enter at least 3 characters to search for a place.')
    setSearchingPlaces(true)
    setError('')
    setPlaceResults([])
    try {
      const response = await fetch(`/api/geocode?q=${encodeURIComponent(query)}`)
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Place search is unavailable.')
      setPlaceResults(result)
      if (!result.length) setError('No places found. Try a street, neighborhood, or landmark.')
    } catch (searchError) {
      setError(searchError.message)
    } finally {
      setSearchingPlaces(false)
    }
  }

  function choosePlace(place) {
    setLocation([Number(place.latitude), Number(place.longitude)])
    setLocationQuery(place.label)
    setPlaceResults([])
    setError('')
  }

  function nextStep() {
    if (!image) return setError('Add a photo so nearby reports can be compared.')
    if (!form.title.trim()) return setError('Add a name for the item.')
    if (!form.description.trim()) return setError('Add a short description to help identify the item.')
    if (!Number.isFinite(Date.parse(form.happenedAt))) return setError('Choose a valid date and time for this report.')
    setError('')
    setStep(2)
  }

  async function submit(event) {
    event.preventDefault()
    if (step < 3) {
      if (step === 1) nextStep()
      else { setError(''); setStep(3) }
      return
    }
    setBusy(true)
    setError('')
    const data = new FormData()
    data.append('image', image)
    data.append('type', type)
    data.append('title', form.title.trim())
    data.append('description', form.description.trim())
    data.append('happenedAt', new Date(form.happenedAt).toISOString())
    data.append('latitude', String(location[0]))
    data.append('longitude', String(location[1]))
    data.append('reporterName', form.reporterName.trim())
    data.append('reporterEmail', form.reporterEmail.trim())
    data.append('emailAlerts', String(form.emailAlerts))
    if (aiDraftId.current) data.append('aiDraftId', aiDraftId.current)
    try {
      const response = await fetch('/api/items', { method: 'POST', headers: { Authorization: `Bearer ${currentUser.token}` }, body: data })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not file this report.')
      const message = result.analysisStatus === 'needs_api_key' ? 'Request logged. Gemini matching needs a GEMINI_API_KEY.' : result.analysisStatus === 'analysis_failed' ? 'Request logged. AI analysis could not finish, but your report is saved.' : type === 'found' ? 'Found report logged and visual details analyzed.' : 'Lost report logged. We’ll track new leads here.'
      onCreated({ item: result.item, message, reporterEmail: currentUser.user.email })
    } catch (submitError) {
      setError(submitError.message)
    } finally {
      setBusy(false)
    }
  }

  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><section className="report-modal wizard-modal" role="dialog" aria-modal="true" aria-labelledby="report-title">
    <div className="modal-heading"><div><p className="eyebrow">{type === 'lost' ? 'LOST ITEM REQUEST' : 'FOUND ITEM REQUEST'}</p><h2 id="report-title">{step === 3 ? 'Review your request' : 'Let’s get the details'}</h2></div><button className="icon-button" onClick={onClose} aria-label="Close"><X size={19} /></button></div>
    <ol className="wizard-stepper">{['Photo & details', 'Place & time', 'Review & alerts'].map((label, index) => <li key={label} className={step === index + 1 ? 'active' : step > index + 1 ? 'complete' : ''}><span>{step > index + 1 ? <Check size={12} /> : index + 1}</span><strong>{label}</strong></li>)}</ol>
    <form className="wizard-form" onSubmit={submit}>
      {step === 1 && <div className="wizard-step-content">
        <div className="helper-tip"><Sparkles size={16} /><p><strong>Start with a clear photo.</strong> Gemini can suggest the item name and visible details. Your own clues are just as useful.</p></div>
        <div className="wizard-upload-row"><label className={`upload-zone wizard-upload ${preview ? 'has-preview' : ''}`}>{preview ? <img src={preview} alt="Selected item preview" /> : <><ImagePlus size={22} /><strong>Take or choose a photo</strong><span>JPG, PNG or WebP · up to 5 MB</span></>}<input type="file" accept="image/jpeg,image/png,image/webp" onChange={chooseImage} required /></label><div className="upload-side-tip"><span className="tip-number">01</span><strong>Good light helps.</strong><p>Show the full item. Keep private details out of the public description.</p></div></div>
        {suggestionState === 'working' && <p className="suggestion-status"><Sparkles size={14} /> Looking for a useful title and description…</p>}
        {suggestions && <div className="suggestion-panel"><div><Sparkles size={15} /><strong>Gemini suggestion</strong><span>Review and edit freely</span></div><button type="button" onClick={() => setForm((current) => ({ ...current, title: suggestions.suggestedTitle, description: suggestions.suggestedDescription }))}>Use suggestions</button><p><b>{suggestions.suggestedTitle}</b><br />{suggestions.suggestedDescription}</p><small><strong>One useful detail:</strong> {suggestions.clarifyingTip}</small></div>}
        {suggestionState.startsWith('error:') && <p className="suggestion-status muted">{suggestionState.slice(6)}</p>}
        <div className="form-grid wizard-fields"><Field name="title" label="What is the item?" placeholder="e.g. Navy blue backpack" maxLength="100" required value={form.title} onChange={(event) => updateField('title', event.target.value)} /><Field name="description" label="Describe it in your own words" placeholder="Color, shape, where it went missing, or anything distinctive." maxLength="1200" rows="3" required textarea value={form.description} onChange={(event) => updateField('description', event.target.value)} /></div>
      </div>}
      {step === 2 && <div className="wizard-step-content">
        <div className="helper-tip"><MapPin size={16} /><p><strong>Choose the most useful spot.</strong> A nearby cross street or landmark is enough. Your exact pin is used to find local reports.</p></div>
        <div className="location-search"><Search size={16} /><input value={locationQuery} onChange={(event) => setLocationQuery(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter') { event.preventDefault(); searchPlaces() } }} aria-label="Search a place or address" placeholder="Search a place, address, or landmark" /><button type="button" onClick={searchPlaces} disabled={searchingPlaces}>{searchingPlaces ? 'Searching…' : 'Search'}</button></div>
        {placeResults.length > 0 && <div className="place-results" role="listbox" aria-label="Location search results">{placeResults.map((place) => <button type="button" role="option" key={`${place.latitude}-${place.longitude}`} onClick={() => choosePlace(place)}><MapPin size={14} /><span>{place.label}</span></button>)}</div>}
        <div className="quick-actions"><button type="button" className="quick-action" onClick={useCurrentLocation} disabled={locating}><LocateFixed size={15} />{locating ? 'Finding you…' : 'Use My GPS'}</button><button type="button" className="quick-action" onClick={() => updateField('happenedAt', localDateTime())}><Clock3 size={15} />Just now</button></div>
        <div className="map-field-head"><strong>Tap the map to place your pin</strong><code>{location[0].toFixed(4)}, {location[1].toFixed(4)}</code></div><LocationMap location={location} onPick={(point) => { setLocation(point); setPlaceResults([]) }} radiusMeters={300} className="wizard-map" />
        <div className="form-grid time-fields"><Field name="happenedAt" label="When did it happen?" type="datetime-local" value={form.happenedAt} onChange={(event) => updateField('happenedAt', event.target.value)} required /><p className="field-helper">Found reports are only matched to Lost reports from an earlier time.</p></div>
        <div className="map-tip"><Compass size={15} /><span>Not sure of the exact spot? Drop the pin near the place you last remember seeing it.</span></div>
      </div>}
      {step === 3 && <div className="wizard-step-content">
        <div className="helper-tip review-tip"><CheckCircle2 size={16} /><p><strong>One last look.</strong> Your description is public; owner-only details on Found reports stay hidden until verification.</p></div>
        <article className="review-card"><div className="review-image">{preview && <img src={preview} alt="Your item" />}<span className={`type-tag ${type}-tag`}>{type.toUpperCase()}</span></div><div className="review-copy"><span className="eyebrow">REQUEST SUMMARY</span><h3>{form.title || 'Untitled item'}</h3><p>{form.description || 'No description added.'}</p><div><MapPin size={13} /> {location[0].toFixed(4)}, {location[1].toFixed(4)}</div><div><Clock3 size={13} /> {new Date(form.happenedAt).toLocaleString()}</div></div></article>
        <div className="review-contact"><div className="form-grid"><Field name="reporterName" label="Your name" placeholder="Name" maxLength="100" required value={form.reporterName} onChange={(event) => updateField('reporterName', event.target.value)} /><Field name="reporterEmail" label="Signed-in email for updates" type="email" value={form.reporterEmail} readOnly /></div>
          <label className="email-alert-toggle"><input type="checkbox" checked={form.emailAlerts} onChange={(event) => updateField('emailAlerts', event.target.checked)} /><span><Mail size={15} /><strong>Email me when my request changes</strong><small>We’ll save this alert preference with your request.</small></span></label>
        </div>
        <p className="email-delivery-note">Email preferences are saved. Sending notifications requires an email provider to be configured.</p>
      </div>}
      {error && <p className="form-error" role="alert">{error}</p>}
      <div className="wizard-actions">{step > 1 ? <button type="button" className="cancel-button" onClick={() => { setError(''); setStep(step - 1) }}><ArrowLeft size={14} /> Back</button> : <button type="button" className="cancel-button" onClick={onClose}>Cancel</button>}{step < 3 ? <button type="button" className="submit-button" onClick={step === 1 ? nextStep : () => { setError(''); setStep(3) }}>Continue <ArrowRight size={15} /></button> : <button type="submit" className="submit-button" disabled={busy}>{busy ? 'Logging request…' : 'Submit request'} <ArrowRight size={15} /></button>}</div>
    </form>
  </section></div>
}

function responseMessage(message) {
  if (message.toLowerCase().includes('gemini_api_key')) return 'error:Gemini photo suggestions need an API key. Keep going with your own description.'
  return `error:${message}`
}

function Field({ name, label, wide, textarea, ...props }) {
  const Control = textarea ? 'textarea' : 'input'
  return <label className={`field-label ${wide ? 'wide' : ''}`}>{label}<Control name={name} {...props} /></label>
}

function AssistantPanel({ activeTab, setActiveTab, events, geminiConfigured, pendingClaims, authEmail, onLogin, onSignOut, onClose, onOpenClaim, onStartReport }) {
  const [guideType, setGuideType] = useState('lost')
  const [description, setDescription] = useState('')
  const [image, setImage] = useState(null)
  const [guideResult, setGuideResult] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function askGuide(event) {
    event.preventDefault()
    if (!image && description.trim().length < 5) {
      setError('Add a short description or photo so I can help.')
      return
    }
    setBusy(true)
    setError('')
    setGuideResult(null)
    try {
      let options
      if (image) {
        const body = new FormData()
        body.append('type', guideType)
        body.append('description', description)
        body.append('image', image)
        options = { method: 'POST', body }
      } else {
        options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: guideType, description }) }
      }
      const response = await fetch('/api/ai/guide', options)
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'The AI Guider could not respond.')
      setGuideResult({ ...result, type: guideType, image })
    } catch (guideError) {
      setError(guideError.message)
    } finally {
      setBusy(false)
    }
  }

  const tabs = [
    { id: 'activity', label: 'Live activity', icon: Activity },
    { id: 'claims', label: 'Claims', icon: ShieldCheck, count: pendingClaims.length },
    { id: 'guider', label: 'AI Guider', icon: Sparkles },
  ]

  return <div className="assistant-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
    <aside className="assistant-panel" role="dialog" aria-modal="true" aria-labelledby="assistant-title">
      <header className="assistant-panel-head"><div className="assistant-panel-brand"><span className="assistant-orb"><Bot size={20} /></span><div><h2 id="assistant-title">AI Detective Assistant</h2><p><i className={geminiConfigured ? 'agent-led online' : 'agent-led'} />{geminiConfigured ? 'Autonomous agent online' : 'Assistant ready · AI key needed for scans'}</p></div></div><button className="icon-button" onClick={onClose} aria-label="Close AI Assistant"><X size={18} /></button></header>
      <div className="assistant-auth-status"><span className={authEmail ? 'signed-in' : 'signed-out'}>{authEmail ? <><UserRound size={14} />{authEmail}</> : 'You are signed out'}</span><button onClick={authEmail ? onSignOut : onLogin}>{authEmail ? <><LogOut size={13} />Log Out</> : <><LogIn size={13} />Log In</>}</button></div>
      <nav className="assistant-tabs" aria-label="Assistant tools">{tabs.map(({ id, label, icon: Icon, count }) => <button key={id} className={activeTab === id ? 'selected' : ''} onClick={() => setActiveTab(id)}><Icon size={14} />{label}{count > 0 && <span>{count}</span>}</button>)}</nav>
      <div className="assistant-panel-body">
        {activeTab === 'activity' && <section className="assistant-activity"><div className="assistant-section-title"><div><p className="eyebrow">AUTONOMOUS DETECTIVE</p><h3>Scan activity</h3></div><span className={geminiConfigured ? 'agent-state active' : 'agent-state'}><i />{geminiConfigured ? 'LIVE' : 'STANDBY'}</span></div><p className="assistant-intro">Recent status from report scans, candidate matching, and verification handoffs.</p><div className="agent-log-list">{events.length ? [...events].reverse().map((entry) => <article className={`agent-log ${entry.eventType}`} key={entry.id}><span className="agent-log-mark"><Activity size={13} /></span><div><p>{entry.message}</p><time>{new Date(entry.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</time></div></article>) : <div className="assistant-empty"><Activity size={20} /><strong>Waiting for agent activity</strong><p>New scans will appear here as reports are submitted.</p></div>}</div><p className="assistant-live-note"><span /> Updates every few seconds</p></section>}
        {activeTab === 'claims' && <section className="assistant-claims"><div className="assistant-section-title"><div><p className="eyebrow">EMAIL OWNERSHIP CHECK</p><h3>Pending claims</h3></div><span className="claim-count">{pendingClaims.length}</span></div><p className="assistant-intro">Verify your signed-in email to unlock the finder’s contact and handover QR.</p>{pendingClaims.length ? pendingClaims.map(({ item, match }) => <article className="pending-claim-card" key={match.id}><div className="claim-card-top"><span className="claim-kicker"><ShieldCheck size={13} /> OTP READY</span><span>{match.score}% match</span></div><strong>{item.title}</strong><p>Possible match: {match.found.title}</p><button className="assistant-primary" onClick={() => onOpenClaim(match)}>Verify claim by email <ArrowRight size={14} /></button></article>) : <div className="assistant-empty"><ShieldCheck size={20} /><strong>No claims waiting</strong><p>Sign in and track a Lost report. Email verification appears here when a match is found.</p></div>}</section>}
        {activeTab === 'guider' && <section className="assistant-guider"><div className="assistant-section-title"><div><p className="eyebrow">REPORT COMPANION</p><h3>Ask the AI Guider</h3></div><Sparkles size={16} /></div><p className="assistant-intro">Describe what you lost or found. I’ll suggest clearer report details and one helpful follow-up.</p><div className="assistant-type-switch"><button className={guideType === 'lost' ? 'selected lost-selected' : ''} onClick={() => { setGuideType('lost'); setGuideResult(null) }}>I Lost Something</button><button className={guideType === 'found' ? 'selected found-selected' : ''} onClick={() => { setGuideType('found'); setGuideResult(null) }}>I Found Something</button></div><form className="assistant-guide-form" onSubmit={askGuide}><label className="assistant-input-label">What do you know so far?<textarea value={description} onChange={(event) => setDescription(event.target.value)} rows="4" maxLength="1200" placeholder={guideType === 'lost' ? 'A navy bag left on the bus near Capitol Hill…' : 'A small wallet found near the market entrance…'} /></label><label className="assistant-photo-pick"><ImagePlus size={15} /><span>{image ? image.name : 'Add a photo for visual suggestions'}</span><input type="file" accept="image/jpeg,image/png,image/webp" onChange={(event) => setImage(event.target.files?.[0] ?? null)} /></label>{error && <p className="assistant-error" role="alert">{error}</p>}<button className="assistant-primary" type="submit" disabled={busy}>{busy ? 'Thinking…' : 'Ask for guidance'} <Send size={14} /></button></form>{guideResult && <article className="guide-answer"><div className="guide-answer-label"><Sparkles size={14} /> SUGGESTED REPORT</div><strong>{guideResult.suggestedTitle || 'Item details'}</strong><p>{guideResult.suggestedDescription}</p><div className="guide-tip"><span>ONE HELPFUL TIP</span><p>{guideResult.clarifyingTip}</p></div><button className="assistant-primary" onClick={() => onStartReport(guideType, guideResult)}>Continue in report wizard <ArrowRight size={14} /></button></article>}</section>}
      </div>
    </aside>
  </div>
}

function AuthModal({ onClose, onAuthenticated, onNotice }) {
  const [step, setStep] = useState('email')
  const [email, setEmail] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function sendCode(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/auth/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, purpose: 'login' }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not send a sign-in code.')
      setStep('code')
      if (result.demoOtp) onNotice(`Local demo OTP for ${email}: ${result.demoOtp}`)
    } catch (sendError) {
      setError(sendError.message)
    } finally {
      setBusy(false)
    }
  }

  async function verifyCode(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, purpose: 'login', code }),
      })
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Could not verify that code.')
      onAuthenticated(result)
    } catch (verifyError) {
      setError(verifyError.message)
    } finally {
      setBusy(false)
    }
  }

  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><section className="claim-modal auth-modal" role="dialog" aria-modal="true" aria-labelledby="auth-title">
    <div className="claim-topline"><span><Mail size={15} /> EMAIL VERIFICATION</span><button className="icon-button" onClick={onClose} aria-label="Close sign in"><X size={19} /></button></div>
    <div className="claim-icon"><ShieldCheck size={22} /></div>
    {step === 'email' ? <><p className="eyebrow">ONE-TIME SIGN IN</p><h2 id="auth-title">Your email,<br /><em>your case file.</em></h2><p className="claim-explainer">Sign in with a six-digit email code before filing reports or claiming a match.</p><form className="claim-form" onSubmit={sendCode}><Field name="email" label="Email address" type="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" autoComplete="email" required />{error && <p className="form-error" role="alert">{error}</p>}<button className="submit-button full-button" disabled={busy}>{busy ? 'Sending code…' : 'Email me a sign-in code'} <ArrowRight size={15} /></button></form></> : <><p className="eyebrow">CODE SENT TO {email.toUpperCase()}</p><h2 id="auth-title">Check your<br /><em>inbox.</em></h2><p className="claim-explainer">Enter the six-digit code. It expires in five minutes.</p><form className="claim-form" onSubmit={verifyCode}><Field name="code" label="6-digit verification code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength="6" value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="000000" required />{error && <p className="form-error" role="alert">{error}</p>}<button className="submit-button full-button" disabled={busy}>{busy ? 'Verifying…' : 'Verify and sign in'} <Check size={15} /></button><button type="button" className="cancel-button full-button" onClick={() => { setStep('email'); setCode(''); setError('') }}>Use a different email</button></form></>}
  </section></div>
}

function ClaimModal({ match, session, onClose, onNotice, onVerified }) {
  const [step, setStep] = useState('ready')
  const [code, setCode] = useState('')
  const [demoOtp, setDemoOtp] = useState('')
  const [result, setResult] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function sendClaimCode() {
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/auth/send-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ purpose: 'claim', matchId: match.id }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Could not send a claim code.')
      setStep('verify')
      if (data.demoOtp) {
        setDemoOtp(data.demoOtp)
        onNotice(`Local demo claim OTP: ${data.demoOtp}`)
      }
    } catch (sendError) {
      setError(sendError.message)
    } finally {
      setBusy(false)
    }
  }

  async function verifyClaim(event) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      const response = await fetch('/api/auth/verify-otp', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.token}` },
        body: JSON.stringify({ purpose: 'claim', matchId: match.id, code }),
      })
      const data = await response.json()
      if (!response.ok) throw new Error(data.error || 'Could not verify this claim.')
      setResult(data)
      setStep('verified')
      onVerified(match.id)
    } catch (verifyError) {
      setError(verifyError.message)
    } finally {
      setBusy(false)
    }
  }

  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}><section className="claim-modal" role="dialog" aria-modal="true" aria-labelledby="claim-title">
    <div className="claim-topline"><span><ShieldCheck size={15} /> EMAIL CLAIM VERIFICATION</span><button className="icon-button" onClick={onClose} aria-label="Close claim verification"><X size={19} /></button></div>
    {step === 'ready' && <><div className="claim-icon"><Mail size={22} /></div><p className="eyebrow">VERIFY YOUR SIGNED-IN EMAIL</p><h2 id="claim-title">Confirm this<br /><em>match is yours.</em></h2><p className="claim-explainer">We’ll send a one-time code to <strong>{session.user.email}</strong>. Once verified, the finder’s contact and a handover QR unlock.</p><p className="claim-explainer"><strong>{match.lost.title}</strong> may match <strong>{match.found.title}</strong>.</p>{error && <p className="form-error" role="alert">{error}</p>}<button className="submit-button full-button" onClick={sendClaimCode} disabled={busy}>{busy ? 'Sending code…' : 'Send claim verification code'} <ArrowRight size={15} /></button><p className="private-footnote"><ShieldCheck size={13} /> Your signed-in account email verifies the claim.</p></>}
    {step === 'verify' && <><div className="claim-icon"><ShieldCheck size={22} /></div><p className="eyebrow">CODE SENT TO {session.user.email.toUpperCase()}</p><h2 id="claim-title">Enter your<br /><em>six-digit code.</em></h2><p className="claim-explainer">This code expires in five minutes.</p><form className="claim-form" onSubmit={verifyClaim}><Field name="claimCode" label="Email verification code" type="text" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{6}" maxLength="6" value={code} onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))} placeholder="000000" required />{demoOtp && <p className="demo-otp-note">Local demo code is shown in the notification toast.</p>}{error && <p className="form-error" role="alert">{error}</p>}<button className="submit-button full-button" disabled={busy}>{busy ? 'Verifying…' : 'Verify and unlock handover'} <Check size={15} /></button><button type="button" className="cancel-button full-button" onClick={() => { setStep('ready'); setCode(''); setError('') }}>Send a new code</button></form></>}
    {step === 'verified' && <><div className="success-seal"><CheckCircle2 size={27} /></div><p className="eyebrow">EMAIL VERIFIED</p><h2 id="claim-title">You’re connected<br /><em>to the finder.</em></h2><p className="claim-explainer">Arrange a safe public handover with the person who found <strong>{match.found.title}</strong>.</p><div className="contact-reveal"><span className="contact-label">YOUR FINDER</span><strong>{result.contact.name}</strong><a href={`mailto:${result.contact.email}`}>{result.contact.email}</a></div><div className="qr-reveal"><img src={result.handoverQr} alt="Temporary handover QR code" /><div><span className="contact-label">HANDOVER PASS</span><strong>Good for 24 hours</strong><p>Show this code when the item is returned.</p></div></div><button className="submit-button full-button" onClick={() => { onNotice('Email verified. Coordinate a safe public handover with the finder.'); onClose() }}>Done <Check size={15} /></button></>}
  </section></div>
}

function HandoverModal({ token, onClose }) {
  const [status, setStatus] = useState('ready')
  const [busy, setBusy] = useState(false)

  async function confirmHandover() {
    setBusy(true)
    try {
      const response = await fetch('/api/handovers/redeem', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      })
      setStatus(response.ok ? 'complete' : 'expired')
    } catch {
      setStatus('offline')
    } finally {
      setBusy(false)
    }
  }

  return <div className="modal-backdrop"><section className="claim-modal" role="dialog" aria-modal="true" aria-labelledby="handover-title">
    <div className="claim-topline"><span><ShieldCheck size={15} /> HANDOVER CONFIRMATION</span><button className="icon-button" onClick={onClose} aria-label="Close"><X size={19} /></button></div>
    <div className={status === 'complete' ? 'success-seal' : 'claim-icon'}>{status === 'complete' ? <CheckCircle2 size={26} /> : <ShieldCheck size={22} />}</div>
    <p className="eyebrow">LOST & FOUND DETECTIVE CLUB</p>
    <h2 id="handover-title">{status === 'complete' ? <>Handover<br /><em>confirmed.</em></> : status === 'ready' ? <>Meet-up<br /><em>check-in.</em></> : <>This pass<br /><em>is unavailable.</em></>}</h2>
    <p className="claim-explainer">{status === 'complete' ? 'The handover has been recorded. Thanks for helping an item find its way home.' : status === 'ready' ? 'Confirm only when the item has been safely returned to its owner.' : status === 'offline' ? 'Could not reach the case server. Check your connection and try again.' : 'This handover pass has expired or has already been used.'}</p>
    {status === 'ready' && <button className="submit-button full-button" onClick={confirmHandover} disabled={busy}>{busy ? 'Checking pass…' : 'Confirm handover'} <Check size={15} /></button>}
    {status !== 'ready' && <button className="submit-button full-button" onClick={onClose}>Close <ArrowRight size={15} /></button>}
  </section></div>
}

export default App