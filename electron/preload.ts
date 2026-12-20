import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('rdpea', {
  // Window controls
  minimize: () => ipcRenderer.send('window:minimize'),
  maximize: () => ipcRenderer.send('window:maximize'),
  close: () => ipcRenderer.send('window:close'),
  pin: (pinned: boolean) => ipcRenderer.send('window:pin', pinned),

  // Connection management
  loadConnections: () => ipcRenderer.invoke('connections:load'),
  saveConnections: (connections: any[]) => ipcRenderer.invoke('connections:save', connections),

  // RDP session
  connect: (connection: any) => ipcRenderer.invoke('rdp:connect', connection),
  disconnect: (connectionId: string) => ipcRenderer.invoke('rdp:disconnect', connectionId),
  getStatus: (connectionId: string) => ipcRenderer.invoke('rdp:status', connectionId),
  sessionListening: (connectionId: string, canDecode: boolean) => ipcRenderer.send('session:listening', connectionId, canDecode),

  // Input forwarding (renderer → main → RDP server)
  sendKeyboard: (connectionId: string, type: 'keydown' | 'keyup', scanCode: number, extended: boolean) =>
    ipcRenderer.send('rdp:keyboard', connectionId, type, scanCode, extended),
  sendMouse: (connectionId: string, type: string, x: number, y: number, button?: string, wheelDelta?: number) =>
    ipcRenderer.send('rdp:mouse', connectionId, type, x, y, button, wheelDelta),

  // Debug logging
  setDebug: (connectionId: string, enabled: boolean) =>
    ipcRenderer.send('rdp:set-debug', connectionId, enabled),
  setDebugGlobal: (enabled: boolean) =>
    ipcRenderer.send('rdp:set-debug-global', enabled),
  onDebugGlobal: (callback: (enabled: boolean) => void) => {
    const handler = (_event: any, enabled: boolean) => callback(enabled);
    ipcRenderer.on('rdp:debug-global', handler);
    return () => ipcRenderer.removeListener('rdp:debug-global', handler);
  },
  getDebugGlobal: () => ipcRenderer.invoke('rdp:get-debug-global'),

  // App info
  getAppVersion: () => ipcRenderer.invoke('app:version'),

  // Hyper-V management
  testHyperV: (host: string, vmName: string) => ipcRenderer.invoke('hyperv:test', host, vmName),
  installHyperVModule: () => ipcRenderer.invoke('hyperv:install-module'),
  startHyperV: (host: string, vmName: string) => ipcRenderer.invoke('hyperv:start', host, vmName),

  // Session windows
  openSessionWindow: (connectionId: string, connectionName: string) =>
    ipcRenderer.send('session:open-window', connectionId, connectionName),

  // Events from main process
  onDebugLog: (callback: (connectionId: string, message: string) => void) => {
    const handler = (_event: any, connectionId: string, message: string) => callback(connectionId, message);
    ipcRenderer.on('rdp:debug-log', handler);
    return () => ipcRenderer.removeListener('rdp:debug-log', handler);
  },
  onFrame: (callback: (connectionId: string, frame: any, sentAt?: number) => void) => {
    const handler = (_event: any, connectionId: string, frame: any, sentAt?: number) => callback(connectionId, frame, sentAt);
    ipcRenderer.on('rdp:frame', handler);
    return () => ipcRenderer.removeListener('rdp:frame', handler);
  },
  onAudio: (callback: (connectionId: string, audioData: any) => void) => {
    const handler = (_event: any, connectionId: string, audioData: any) => callback(connectionId, audioData);
    ipcRenderer.on('rdp:audio', handler);
    return () => ipcRenderer.removeListener('rdp:audio', handler);
  },
  onConnected: (callback: (connectionId: string, info?: { width: number; height: number; dynamicResize?: boolean }) => void) => {
    const handler = (_event: any, connectionId: string, info?: { width: number; height: number; dynamicResize?: boolean }) => callback(connectionId, info);
    ipcRenderer.on('rdp:connected', handler);
    return () => ipcRenderer.removeListener('rdp:connected', handler);
  },
  onResized: (callback: (connectionId: string, size: { width: number; height: number }) => void) => {
    const handler = (_event: any, connectionId: string, size: { width: number; height: number }) => callback(connectionId, size);
    ipcRenderer.on('rdp:resized', handler);
    return () => ipcRenderer.removeListener('rdp:resized', handler);
  },
  onPointer: (callback: (connectionId: string, update: any) => void) => {
    const handler = (_event: any, connectionId: string, update: any) => callback(connectionId, update);
    ipcRenderer.on('rdp:pointer', handler);
    return () => ipcRenderer.removeListener('rdp:pointer', handler);
  },
  requestResize: (connectionId: string, width: number, height: number) =>
    ipcRenderer.invoke('rdp:resize', connectionId, width, height),
  onDisconnected: (callback: (connectionId: string) => void) => {
    const handler = (_event: any, connectionId: string) => callback(connectionId);
    ipcRenderer.on('rdp:disconnected', handler);
    return () => ipcRenderer.removeListener('rdp:disconnected', handler);
  },
  // wolMac is set when a Wake-on-LAN packet was sent for this failed attempt
  onError: (callback: (connectionId: string, message: string, wolMac?: string) => void) => {
    const handler = (_event: any, connectionId: string, message: string, wolMac?: string) => callback(connectionId, message, wolMac);
    ipcRenderer.on('rdp:error', handler);
    return () => ipcRenderer.removeListener('rdp:error', handler);
  },
  onMacDetected: (callback: (connectionId: string, mac: string) => void) => {
    const handler = (_event: any, connectionId: string, mac: string) => callback(connectionId, mac);
    ipcRenderer.on('connections:mac-detected', handler);
    return () => ipcRenderer.removeListener('connections:mac-detected', handler);
  },

  // Shell
  openExternal: (url: string) => ipcRenderer.send('shell:open-external', url),

  // Auto-update
  checkForUpdates: () => ipcRenderer.send('update:check'),
  restartAndInstall: () => ipcRenderer.send('update:install'),
  getUpdateState: () => ipcRenderer.invoke('update:get-state'),

  // Auto-update events
  onUpdateChecking: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('update:checking', handler);
    return () => ipcRenderer.removeListener('update:checking', handler);
  },
  onUpdateAvailable: (callback: (version: string) => void) => {
    const handler = (_event: any, version: string) => callback(version);
    ipcRenderer.on('update:available', handler);
    return () => ipcRenderer.removeListener('update:available', handler);
  },
  onUpdateNotAvailable: (callback: () => void) => {
    const handler = () => callback();
    ipcRenderer.on('update:not-available', handler);
    return () => ipcRenderer.removeListener('update:not-available', handler);
  },
  onUpdateProgress: (callback: (percent: number) => void) => {
    const handler = (_event: any, percent: number) => callback(percent);
    ipcRenderer.on('update:progress', handler);
    return () => ipcRenderer.removeListener('update:progress', handler);
  },
  onUpdateReady: (callback: (version: string) => void) => {
    const handler = (_event: any, version: string) => callback(version);
    ipcRenderer.on('update:ready', handler);
    return () => ipcRenderer.removeListener('update:ready', handler);
  },
  onUpdateError: (callback: (error: string) => void) => {
    const handler = (_event: any, error: string) => callback(error);
    ipcRenderer.on('update:error', handler);
    return () => ipcRenderer.removeListener('update:error', handler);
  },
});
