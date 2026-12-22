import { Navigate, NavLink, Route, Routes, useLocation } from 'react-router';
import { ErrorState, Loading } from './components/States';
import { ActionDetailPage, ActionsPage } from './pages/Actions';
import { AdminPage } from './pages/Admin';
import { AnalysisPage } from './pages/Analysis';
import { BatchDetailPage } from './pages/BatchDetail';
import { ChatPage } from './pages/Chat';
import { ConversationDetailPage } from './pages/ConversationDetail';
import { ConversationsPage } from './pages/Conversations';
import { IngestPage } from './pages/Ingest';
import { InsightsPage } from './pages/Insights';
import { InvitationPage } from './pages/Invitation';
import { LoginPage } from './pages/Login';
import { OpsPage } from './pages/Ops';
import { QualityPage } from './pages/Quality';
import { RunDetailPage } from './pages/RunDetail';
import { TaxonomyPage } from './pages/Taxonomy';
import { useSession } from './session';

function Shell({ children }: { children: React.ReactNode }) {
  const { me, signOut, can } = useSession();
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden="true">◆</span>
          <span>Conversation Intelligence</span>
        </div>
        <nav aria-label="Main">
          <NavLink to="/conversations">Conversations</NavLink>
          <NavLink to="/ingest">Ingestion</NavLink>
          <NavLink to="/analysis">Analysis</NavLink>
          <NavLink to="/insights">Insights</NavLink>
          <NavLink to="/chat">Ask</NavLink>
          <NavLink to="/actions">Actions</NavLink>
          <NavLink to="/quality">Quality</NavLink>
          {can('analysis:admin') ? <NavLink to="/ops">Operations</NavLink> : null}
          {can('members:manage') ? <NavLink to="/admin">Administration</NavLink> : null}
        </nav>
        {me ? (
          <div className="who">
            <span className="org">{me.organization.name}</span>
            <span className="muted small">
              {me.user.displayName} · <span className="badge role">{me.role}</span>
            </span>
            <button type="button" className="button ghost" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        ) : null}
      </header>
      {me?.demoMode ? (
        <div className="banner" role="note">
          Demo mode: synthetic data only. Every name, number and company here is fictional.
        </div>
      ) : null}
      <main id="main" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}

export function App() {
  const { me, loading, error, refresh } = useSession();
  const location = useLocation();

  if (loading) return <Loading label="Checking your session…" />;
  if (error) return <ErrorState error={error} onRetry={() => void refresh()} />;
  if (!me) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/invitation" element={<InvitationPage />} />
        <Route path="*" element={<Navigate to="/login" replace state={{ from: location.pathname }} />} />
      </Routes>
    );
  }
  return (
    <Shell>
      <Routes>
        <Route path="/" element={<Navigate to="/conversations" replace />} />
        <Route path="/login" element={<Navigate to="/conversations" replace />} />
        <Route path="/conversations" element={<ConversationsPage />} />
        <Route path="/conversations/:id" element={<ConversationDetailPage />} />
        <Route path="/ingest" element={<IngestPage />} />
        <Route path="/batches/:id" element={<BatchDetailPage />} />
        <Route path="/analysis" element={<AnalysisPage />} />
        <Route path="/analysis/runs/:id" element={<RunDetailPage />} />
        <Route path="/analysis/taxonomies/:id" element={<TaxonomyPage />} />
        <Route path="/insights" element={<InsightsPage />} />
        <Route path="/chat" element={<ChatPage />} />
        <Route path="/chat/:id" element={<ChatPage />} />
        <Route path="/actions" element={<ActionsPage />} />
        <Route path="/actions/:id" element={<ActionDetailPage />} />
        <Route path="/ops" element={<OpsPage />} />
        <Route path="/quality" element={<QualityPage />} />
        <Route path="/admin" element={<AdminPage />} />
        <Route path="/invitation" element={<p>You are already signed in. Sign out first to accept an invitation for another account.</p>} />
        <Route path="*" element={<p>Page not found.</p>} />
      </Routes>
    </Shell>
  );
}
