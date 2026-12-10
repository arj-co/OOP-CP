/**
 * App.tsx — Root consumer messenger application.
 * Wires navigation (Chats, Groups, Contacts, Starred, Archived, Settings),
 * New Chat modal, conversation preferences, 1-to-1 calls, and room video meetings.
 */
import { useState, useCallback, useEffect, useRef } from 'react';
import type { NavView, ChatContext, ConversationPrefs } from './types';
import { useChatSocket } from './hooks/useChatSocket';

import NavRail from './components/NavRail';
import LoginModal from './components/LoginModal';
import NewChatModal from './components/NewChatModal';
import ChatsView from './components/ChatsView';
import PeopleView from './components/PeopleView';
import RoomsView from './components/RoomsView';
import SettingsView from './components/SettingsView';
import SecurityView, { VerifyContactDialog } from './components/SecurityView';
import CallOverlay from './components/CallOverlay';
import GroupMeetingOverlay from './components/GroupMeetingOverlay';
import { contextKey } from './components/ChatSidebar';

export default function App() {
  const api = useChatSocket();
  const [activeView, setActiveView] = useState<NavView>('chats');
  const [activeContext, setActiveContext] = useState<ChatContext>({ type: 'global' });
  const [activeMeetingRoom, setActiveMeetingRoom] = useState<string | null>(null);
  const [newChatOpen, setNewChatOpen] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [mobileShowChat, setMobileShowChat] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [prefs, setPrefs] = useState<Record<string, ConversationPrefs>>({});

  // Load per-user conversation preferences (starred, archived, muted) from localStorage
  useEffect(() => {
    if (!api.username) {
      setPrefs({});
      return;
    }
    try {
      const raw = localStorage.getItem(`chatdesk_prefs_${api.username}`);
      if (raw) {
        setPrefs(JSON.parse(raw) as Record<string, ConversationPrefs>);
      }
    } catch {
      // ignore
    }
  }, [api.username]);

  const handleTogglePref = useCallback(
    (ctx: ChatContext, key: keyof ConversationPrefs) => {
      const k = contextKey(ctx);
      setPrefs((prev) => {
        const current = prev[k] ?? {};
        const next: Record<string, ConversationPrefs> = {
          ...prev,
          [k]: { ...current, [key]: !current[key] },
        };
        if (api.username) {
          try {
            localStorage.setItem(`chatdesk_prefs_${api.username}`, JSON.stringify(next));
          } catch {
            // ignore
          }
        }
        return next;
      });
    },
    [api.username]
  );

  // Watch for error messages that indicate registration/login failure
  const prevMsgLen = useRef(0);
  useEffect(() => {
    const newMsgs = api.messages.slice(prevMsgLen.current);
    prevMsgLen.current = api.messages.length;
    for (const m of newMsgs) {
      if (m.kind === 'error' && !api.username) {
        setLoginError(m.body);
      }
    }
  }, [api.messages, api.username]);

  // After login, fetch initial state
  useEffect(() => {
    if (api.username) {
      api.requestUserList();
      api.requestRoomList();
    }
  }, [api.username]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleConnect = useCallback(
    (bridgeUrl: string, username: string, password: string, mode: 'login' | 'register') => {
      setLoginError(null);
      api.connect(bridgeUrl, username, password, mode);
    },
    [api]
  );

  useEffect(() => {
    // Debug/test handle; never exposed in a production build.
    if (import.meta.env.DEV) ((window as unknown) as Record<string, unknown>).__chatSocketAPI = api;
  }, [api]);

  const handleSelectContext = useCallback((ctx: ChatContext) => {
    setActiveContext(ctx);
    setMobileShowChat(true);
  }, []);

  const openMeeting = useCallback(
    (room: string) => {
      if (!api.joinedRooms.includes(room)) return;
      setActiveMeetingRoom(room);
    },
    [api.joinedRooms]
  );

  const activeMeeting =
    activeMeetingRoom && api.joinedRooms.includes(activeMeetingRoom) ? activeMeetingRoom : null;

  const starredCount = Object.values(prefs).filter((p) => p.starred && !p.archived).length;
  const archivedCount = Object.values(prefs).filter((p) => p.archived).length;
  const showLogin = api.status !== 'connected' || !api.username;
  const isChatView = activeView === 'chats' || activeView === 'starred' || activeView === 'archived';
  const filterMode = activeView === 'starred' ? 'starred' : activeView === 'archived' ? 'archived' : 'all';

  return (
    <div className="app-shell">
      {showLogin && (
        <LoginModal
          status={api.status}
          error={api.username ? null : loginError}
          onConnect={handleConnect}
        />
      )}

      {newChatOpen && api.username && (
        <NewChatModal
          username={api.username}
          onlineUsers={api.onlineUsers}
          joinedRooms={api.joinedRooms}
          discoveredRooms={api.discoveredRooms}
          onStartDm={(peer) => {
            setActiveContext({ type: 'dm', peer });
            setActiveView('chats');
            setMobileShowChat(true);
          }}
          onJoinRoom={(room) => {
            api.joinRoom(room);
            setActiveContext({ type: 'room', room });
            setActiveView('chats');
            setMobileShowChat(true);
          }}
          onCreateRoom={(room) => {
            api.createRoom(room);
            setActiveContext({ type: 'room', room });
            setActiveView('chats');
            setMobileShowChat(true);
          }}
          onClose={() => setNewChatOpen(false)}
        />
      )}

      <NavRail
        activeView={activeView}
        onViewChange={(v) => {
          setActiveView(v);
          if (v === 'chats' || v === 'starred' || v === 'archived') {
            setMobileShowChat(false);
          }
        }}
        onNewChat={() => setNewChatOpen(true)}
        username={api.username}
        status={api.status}
        onDisconnect={api.disconnect}
        starredCount={starredCount}
        archivedCount={archivedCount}
        securityAttention={!!api.security && (
          api.security.status !== 'ready' || !!api.security.unsavedRecoveryKey || api.security.verificationRequests.length > 0
        )}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      {isChatView && (
        <ChatsView
          api={api}
          activeContext={activeContext}
          onContextChange={handleSelectContext}
          filterMode={filterMode}
          prefs={prefs}
          onTogglePref={handleTogglePref}
          onOpenArchived={() => setActiveView('archived')}
          onBackToChats={() => setActiveView('chats')}
          onOpenMeeting={openMeeting}
          onOpenMobileNav={() => setMobileNavOpen(true)}
          mobileShowChat={mobileShowChat}
          onMobileBackToList={() => setMobileShowChat(false)}
        />
      )}

      {activeView === 'contacts' && (
        <PeopleView
          username={api.username ?? ''}
          onlineUsers={api.onlineUsers}
          totalUsers={api.totalUsers}
          presenceEvents={api.presenceEvents}
          onRequestUsers={api.requestUserList}
          onOpenDm={(peer) => {
            setActiveContext({ type: 'dm', peer });
            setActiveView('chats');
            setMobileShowChat(true);
          }}
          onViewChange={setActiveView}
          onContextChange={(ctx) => {
            setActiveContext(ctx);
            setActiveView('chats');
            setMobileShowChat(true);
          }}
          onOpenMobileNav={() => setMobileNavOpen(true)}
        />
      )}

      {activeView === 'groups' && (
        <RoomsView
          username={api.username ?? ''}
          joinedRooms={api.joinedRooms}
          discoveredRooms={api.discoveredRooms}
          roomMembers={api.roomMembers}
          roomEvents={api.roomEvents}
          onJoinRoom={api.joinRoom}
          onCreateRoom={api.createRoom}
          onLeaveRoom={api.leaveRoom}
          onRequestRooms={api.requestRoomList}
          onRequestRoomMembers={api.requestRoomMembers}
          onContextChange={(ctx) => {
            setActiveContext(ctx);
            setMobileShowChat(true);
          }}
          onViewChange={(v) => setActiveView(v)}
          onOpenMobileNav={() => setMobileNavOpen(true)}
        />
      )}

      {activeView === 'security' && (
        <SecurityView security={api.security} actions={api.securityActions} knownUsers={api.onlineUsers} />
      )}
      {api.security && api.security.verificationRequests.length > 0 && (
        <VerifyContactDialog security={api.security} actions={api.securityActions} />
      )}

      {activeView === 'settings' && (
        <SettingsView
          username={api.username ?? ''}
          status={api.status}
          onDisconnect={api.disconnect}
          onOpenMobileNav={() => setMobileNavOpen(true)}
        />
      )}

      {(api.call || api.callError) && (
        <CallOverlay
          call={api.call}
          signals={api.callSignals}
          error={api.callError}
          getIceServers={api.getIceServers}
          sendSignal={api.sendCallSignal}
          accept={api.acceptCall}
          reject={api.rejectCall}
          cancel={api.cancelCall}
          end={api.endCall}
          markActive={api.markCallActive}
          clearError={api.clearCallError}
        />
      )}

      {activeMeeting && (
        <GroupMeetingOverlay
          roomName={activeMeeting}
          getCredentials={api.getRoomMeetingCredentials}
          getMediaKey={api.getRoomMeetingMediaKey}
          onClose={() => setActiveMeetingRoom(null)}
        />
      )}
    </div>
  );
}
