const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lifeLens', {
  // ── Existing ────────────────────────────────────────────────────────────────
  // Receive new screenshot entries from main process
  onNewEntry: (callback) => {
    ipcRenderer.on('lifelens:new-entry', (_event, entry) => callback(entry));
  },
  // Receive status changes
  onStatus: (callback) => {
    ipcRenderer.on('lifelens:status', (_event, status) => callback(status));
  },

  // ── Aggregation ─────────────────────────────────────────────────────────────
  // Get aggregations list with optional filters
  getAggregations: (filters) => ipcRenderer.invoke('lifelens:get-aggregations', filters),

  // Get a single aggregation detail by bucket key
  getAggregationDetail: (bucketKey) => ipcRenderer.invoke('lifelens:get-aggregation-detail', bucketKey),

  // Get heatmap data for the last N days
  getHeatmapData: (days) => ipcRenderer.invoke('lifelens:get-heatmap-data', { days }),

  // Get current aggregation processing status
  getAggregationStatus: () => ipcRenderer.invoke('lifelens:get-aggregation-status'),

  // Receive new aggregation results in real-time
  onNewAggregation: (callback) => {
    ipcRenderer.on('lifelens:new-aggregation', (_event, aggregation) => callback(aggregation));
  },

  // Receive aggregation status updates
  onAggregationStatus: (callback) => {
    ipcRenderer.on('lifelens:aggregation-status', (_event, status) => callback(status));
  },

  // ── QA ───────────────────────────────────────────────────────────────────────
  // Agentic QA: ask a question, get answer + search steps
  askQuestion: (question) => ipcRenderer.invoke('lifelens:qa-ask', question),
});
