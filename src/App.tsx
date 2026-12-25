import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { StudioOverlays } from './app/StudioOverlays';
import { WorkspaceView } from './app/WorkspaceView';
import { useStudio } from './app/useStudio';
import { useVisualViewport } from './app/useVisualViewport';

function App() {
  useVisualViewport();
  const studio = useStudio();
  const auth = studio.headerProps.auth;

  return (
    <div className="app-shell">
      <Header {...studio.headerProps} />
      {!auth.isAuthorized && auth.authError && (
        <div className="mobile-auth-banner" role="alert">{auth.authError}</div>
      )}
      <div className="studio-body">
        <Sidebar {...studio.sidebarProps} />
        <WorkspaceView {...studio.workspaceProps} />
      </div>
      <StudioOverlays {...studio.overlayProps} />
    </div>
  );
}

export default App;
