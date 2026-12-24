import { useEffect, useState } from 'react';
import { AlertTriangle, RefreshCw, X } from '@/lib/icons';
import type { KernelClient } from '@swarmide/shared';
import { Badge, Button, Card, CardContent, CardFooter, CardHeader, CardTitle, Tabs, TabsContent, TooltipProvider } from '@/components/ui';
import { cn } from '@/lib/utils';
import {
  SwarmProvider,
  filterVisibleNotices,
  useSwarmActions,
  useSwarmSelector,
  type CenterTab,
  type NoticeBanner,
} from './store/SwarmContext';
import { isTaskBusy } from './store/taskState';
import { Sidebar } from './components/Sidebar';
import { AvatarSlotsProvider } from './lib/avatars';
import { leadWorkingDir } from './lib/workspaceRoots';
import { TopBar } from './components/TopBar';
import { TimelineView } from './components/TimelineView';
import { ActionDock } from './components/ActionDock';
import { ConnectedQueueBar } from './components/timeline/QueueBar';
import { ToolInspector } from './components/timeline/ToolInspector';
import { BoardView } from './components/BoardView';
import { DiffView } from './components/DiffView';
import { TerminalDrawer } from './components/TerminalDrawer';
import { ChatFind } from './components/timeline/ChatFind';
import { Composer } from './components/Composer';
import { DraftTeamBar } from './components/timeline/DraftTeamBar';
import { DraftProjectBar, DraftResumeList } from './components/timeline/DraftProject';
import { AskUserPanel } from './components/cards/AskUserPanel';
import { RightPanel } from './components/RightPanel';
import { SeatDrawer } from './components/SeatDrawer';
import { RolesView } from './components/RolesView';
import { SettingsView } from './components/SettingsView';
import { SearchModal } from './components/SearchModal';
import { ApprovalTrayModal } from './components/ApprovalTrayModal';
import { LinkBaseDirContext, MarkdownContent } from './components/MarkdownContent';
import { ImageViewer } from './components/ImageViewer';
import { CommandPalette } from './components/CommandPalette';
import { GlobalKeybindings } from './components/GlobalKeybindings';
import { FilesView } from './components/FilesView';
import { WebPreviewView } from './components/preview/WebPreviewView';
import { FileContextMenu } from './components/FileContextMenu';
import { InAppFileOpener } from './components/InAppFileOpener';

const TAB_PANEL_CLS = 'flex-1 min-h-0 flex flex-col overflow-hidden rounded-none focus-visible:ring-inset focus-visible:ring-offset-0';

const NOTICE_TONE: Record<NoticeBanner['level'], string> = {
  error: 'text-destructive-subtle-foreground',
  warn: 'text-warning-subtle-foreground',
  info: 'text-foreground',
};

const EXTRA_TABS: readonly [CenterTab, React.ComponentType][] = [
  ['board', BoardView],
  ['diff', DiffView],
  ['files', FilesView],
  ['preview', WebPreviewView],
];

function SwarmShell() {
  // Avatar slots of the task in view; the sidebar re-scopes them per project group.
  const avatarSlots = useSwarmSelector((st) => st.tasks.find((t) => t.id === st.activeTaskId)?.avatarSlots ?? null);
  const { retryConnection, setCenterTab, dismissNotice, pauseNoticeDismiss, resumeNoticeDismiss } = useSwarmActions();
  const projectDir = useSwarmSelector((s) => leadWorkingDir(s.snapshot));
  const loading = useSwarmSelector((s) => s.loading);
  const connectionError = useSwarmSelector((s) => s.connectionError);
  const primaryNav = useSwarmSelector((s) => s.primaryNav);
  const centerTab = useSwarmSelector((s) => s.centerTab);
  const activeTaskId = useSwarmSelector((s) => s.activeTaskId);
  const rightPanelOpen = useSwarmSelector((s) => s.rightPanelOpen);
  const notices = useSwarmSelector((s) => s.notices);
  const visibleNotices = filterVisibleNotices(notices, activeTaskId);

  const running = useSwarmSelector((s) => s.tasks.filter(isTaskBusy).length);
  const todo = useSwarmSelector((s) => s.tasks.reduce((n, t) => n + t.todoCount, 0));
  useEffect(() => {
    if (!loading && !connectionError)
      void window.swarmDesktop?.reportActivity?.(running, todo).catch(() => {
        /* renderer unloading */
      });
  }, [running, todo, loading, connectionError]);
  useEffect(() => {
    for (const n of notices) if (n.level === 'error') pauseNoticeDismiss(n.id);
  }, [notices, pauseNoticeDismiss]);
  const [find, setFind] = useState(0);
  useEffect(() => {
    const open = () => setFind((n) => n + 1);
    window.addEventListener('chat-find', open);
    return () => window.removeEventListener('chat-find', open);
  }, []);
  useEffect(() => {
    if (primaryNav !== 'task' || centerTab !== 'chat') setFind(0);
  }, [primaryNav, centerTab]);
  useEffect(() => setFind(0), [activeTaskId]);

  if (loading) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-background text-ui text-muted-foreground">
        正在连接 Tutti 内核…
      </div>
    );
  }

  if (connectionError) {
    return (
      <div className="h-screen w-screen flex items-center justify-center bg-sidebar p-6">
        <Card className="w-[460px] max-w-full rounded-2xl shadow-lg">
          <CardHeader className="pb-1">
            <div className="flex items-center gap-2.5 text-warning-subtle-foreground">
              <AlertTriangle className="size-5 shrink-0" />
              <CardTitle className="text-base">未能连接到 Tutti 内核</CardTitle>
            </div>
          </CardHeader>
          <CardContent className="pb-2">
            <p className="text-ui leading-relaxed text-muted-foreground">{connectionError}</p>
          </CardContent>
          <CardFooter className="justify-end border-t-0 pt-0">
            <Button size="sm" onClick={() => void retryConnection()}>
              <RefreshCw className="size-3.5" />
              重试连接
            </Button>
          </CardFooter>
        </Card>
      </div>
    );
  }

  return (
    <AvatarSlotsProvider value={avatarSlots}>
      <LinkBaseDirContext.Provider value={projectDir}>
        <div className="h-screen w-screen flex overflow-hidden bg-sidebar text-foreground">
          <Sidebar />

          <div className="my-2 mr-2 flex min-w-0 flex-1 overflow-hidden rounded-xl border border-border bg-background">
            {primaryNav === 'roles' ? (
              <RolesView />
            ) : primaryNav === 'settings' ? (
              <SettingsView />
            ) : (
              <div className="flex-1 min-w-0 flex overflow-hidden">
                <Tabs
                  value={centerTab}
                  onValueChange={(next) => setCenterTab(next as CenterTab)}
                  className="flex-1 min-w-0 gap-0 overflow-hidden"
                >
                  <main className="relative flex-1 min-w-0 flex flex-col bg-background overflow-hidden">
                    <TopBar />

                    <TabsContent value="chat" className={cn(TAB_PANEL_CLS, !activeTaskId && 'justify-center pb-[12vh]')}>
                      {find > 0 && activeTaskId && <ChatFind taskId={activeTaskId} request={find} close={() => setFind(0)} />}
                      <TimelineView key={activeTaskId} />
                      <ConnectedQueueBar />
                      <AskUserPanel />
                      <div className={cn('shrink-0 bg-background px-6 pb-4', activeTaskId && 'pt-2')}>
                        {!activeTaskId && <DraftTeamBar />}
                        {/* With something to decide, dock and composer share one surface (outer radius = composer radius + 4px gap). */}
                        <div className="mx-auto max-w-[780px] rounded-[20px] has-data-dock:bg-muted has-data-dock:p-1">
                          <ActionDock />
                          <Composer />
                          {!activeTaskId && <DraftProjectBar />}
                        </div>
                        {!activeTaskId && <DraftResumeList />}
                      </div>
                    </TabsContent>
                    {EXTRA_TABS.map(([tab, View]) => (
                      <TabsContent key={tab} value={tab} className={TAB_PANEL_CLS}>
                        <View />
                      </TabsContent>
                    ))}
                    <TerminalDrawer />
                  </main>
                </Tabs>

                {rightPanelOpen && <RightPanel />}
              </div>
            )}
          </div>

          {visibleNotices.length > 0 && (
            <div
              data-testid="notice-toast-stack"
              className="pointer-events-none fixed top-[52px] right-4 z-[80] flex flex-col items-end gap-1.5 max-w-[420px]"
            >
              {visibleNotices.map((n) => (
                <div
                  key={n.id}
                  data-testid={`notice-toast-${n.id}`}
                  role={n.level === 'error' ? 'alert' : 'status'}
                  onMouseEnter={() => pauseNoticeDismiss(n.id)}
                  onMouseLeave={() => n.level !== 'error' && resumeNoticeDismiss(n.id)}
                  className={cn(
                    'pointer-events-auto rounded-xl border border-border bg-popover px-3 py-1.5 text-ui shadow-lg flex items-center gap-2',
                    NOTICE_TONE[n.level],
                  )}
                >
                  <div className="min-w-0 select-text max-h-[35vh] overflow-auto leading-snug break-words">
                    <MarkdownContent content={n.message} inline />
                  </div>
                  {n.count && n.count > 1 && (
                    <Badge
                      data-testid={`notice-count-${n.id}`}
                      variant="secondary"
                      className="px-1.5 py-0 text-2xs font-semibold tabular-nums"
                    >
                      ×{n.count}
                    </Badge>
                  )}
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label="关闭通知"
                    onClick={() => dismissNotice(n.id)}
                    className="size-6 shrink-0 rounded-sm text-current hover:bg-foreground/10"
                  >
                    <X className="size-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          )}

          <SeatDrawer />
          <ToolInspector />
          <SearchModal />
          <CommandPalette />
          <GlobalKeybindings />
          <InAppFileOpener />
          <FileContextMenu />
          <ApprovalTrayModal />
          <ImageViewer />
        </div>
      </LinkBaseDirContext.Provider>
    </AvatarSlotsProvider>
  );
}

export function App({ injectedClient }: { injectedClient?: KernelClient } = {}) {
  return (
    <TooltipProvider delayDuration={250}>
      <SwarmProvider injectedClient={injectedClient}>
        <SwarmShell />
      </SwarmProvider>
    </TooltipProvider>
  );
}
