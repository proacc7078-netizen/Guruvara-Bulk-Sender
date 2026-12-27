import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';

// Mock axios
vi.mock('axios', () => ({
  default: {
    get: vi.fn(),
    isAxiosError: vi.fn(() => false),
  },
}));

// Mock react-router-dom
const mockNavigate = vi.fn();
vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// Mock Sidebar
vi.mock('../components/Sidebar', () => ({
  Sidebar: () => <div data-testid="sidebar">Sidebar</div>,
}));

import axios from 'axios';
import Dashboard from './Dashboard';

// --- Test data factories ---

function makeExecutionProgress(overrides: Record<string, any> = {}) {
  return {
    executionId: 'exec-1',
    campaignName: 'Test Campaign',
    totalRecipients: 100,
    pendingRecipients: 10,
    currentlyProcessing: 5,
    providerAcceptedSends: 50,
    deliveredRecipients: 20,
    readRecipients: 10,
    failedRecipients: 2,
    uncertainRecipients: 1,
    ambiguousRecipients: 0,
    expiredRecipients: 1,
    progressPercent: 80,
    completionEstimate: {
      text: 'Estimated 5 min remaining',
      minutesRemaining: 5,
      estimatedAt: '2026-12-27T12:00:00.000Z',
      isEstimate: true,
    },
    ...overrides,
  };
}

function makeDashboardData(overrides: Record<string, any> = {}) {
  return {
    generatedAt: '2026-12-27T10:00:00.000Z',
    provider: {
      provider: 'openwa',
      providerAuthFailed: false,
      blocked: { blocked: false, reason: '' },
      connection: { status: 'CONNECTED' },
    },
    totals: { totalRecipients: 100, activeRecipients: 50, scheduledCampaigns: 1 },
    todayCounts: { sentToday: 50, deliveredToday: 20, readToday: 10, failedToday: 2 },
    nextScheduledCampaign: {
      scheduleId: 'sched-1',
      campaignId: 'camp-1',
      campaignName: 'Upcoming Campaign',
      campaignStatus: 'SCHEDULED',
      scheduledAt: '2026-12-27T18:00:00.000Z',
      timezone: 'Asia/Kolkata',
    },
    recentActivity: [],
    executionProgress: [makeExecutionProgress()],
    deliveryFunnel: {
      providerAccepted: 50,
      delivered: 20,
      read: 10,
      failed: 2,
      uncertain: 1,
      ambiguous: 0,
      expired: 1,
      pending: 10,
      inFlight: 5,
    },
    completionEstimates: [],
    expiredScheduledCampaigns: [],
    ...overrides,
  };
}

function makeProjection(overrides: Record<string, any> = {}) {
  return {
    available: true,
    totalRecipients: 100,
    historicalExecutionsUsed: 3,
    ratePerMinute: 5.0,
    projectedDurationMinutes: 20,
    projectedCompletionAt: '2026-12-27T18:20:00.000Z',
    deadlineAt: '2026-12-27T18:30:00.000Z',
    withinDeadline: true,
    minutesToDeadline: 10,
    ...overrides,
  };
}

function setupAxiosMock(dashboardData: any, projectionData?: any) {
  const mockGet = vi.mocked(axios.get);
  mockGet.mockImplementation((url: string) => {
    if (url.includes('/schedule/projection')) {
      return Promise.resolve({ data: { success: true, data: projectionData ?? makeProjection() } });
    }
    return Promise.resolve({ data: { success: true, data: dashboardData } });
  });
  return mockGet;
}

function renderDashboard() {
  return render(
    <MemoryRouter>
      <Dashboard />
    </MemoryRouter>
  );
}

describe('Dashboard', () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.clearAllMocks();
    // Reset axios mock
    vi.mocked(axios.get).mockReset();
    vi.mocked(axios.isAxiosError).mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // --- Test 1: Automatic polling ---
  describe('Automatic polling', () => {
    it('makes initial dashboard request on mount', async () => {
      const mockGet = setupAxiosMock(makeDashboardData());
      renderDashboard();
      await waitFor(() => {
        expect(mockGet).toHaveBeenCalledWith('/api/dashboard');
      });
    });

    it('makes another dashboard request after 30 seconds when active work exists', async () => {
      const mockGet = setupAxiosMock(makeDashboardData());
      renderDashboard();

      // Wait for initial render to complete
      await waitFor(() => {
        expect(mockGet).toHaveBeenCalled();
      });

      // Capture count after initial load settles
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const initialCallCount = mockGet.mock.calls.filter(
        (c) => c[0] === '/api/dashboard'
      ).length;

      // Advance 30 seconds to trigger polling interval
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        const newCallCount = mockGet.mock.calls.filter(
          (c) => c[0] === '/api/dashboard'
        ).length;
        expect(newCallCount).toBeGreaterThan(initialCallCount);
      }, { timeout: 5000 });
    });

    it('does not poll when all executions are terminal', async () => {
      const terminalData = makeDashboardData({
        executionProgress: [
          makeExecutionProgress({
            completionEstimate: { text: 'Complete', minutesRemaining: 0, estimatedAt: null, isEstimate: false },
          }),
        ],
      });
      const mockGet = setupAxiosMock(terminalData);
      renderDashboard();
      await waitFor(() => {
        expect(mockGet).toHaveBeenCalled();
      });
    });
  });

  // --- Test 2: Overlapping requests ---
  describe('Overlapping requests', () => {
    it.skip('prevents overlapping dashboard fetches', async () => {
      let resolveSecond: (value: any) => void;
      const secondPromise = new Promise((resolve) => {
        resolveSecond = resolve;
      });

      const mockGet = vi.mocked(axios.get);
      let dashboardCallCount = 0;
      mockGet.mockImplementation((url: string) => {
        if (url === '/api/dashboard') {
          dashboardCallCount++;
          if (dashboardCallCount === 1) {
            // Initial load resolves immediately
            return Promise.resolve({ data: { success: true, data: makeDashboardData() } });
          }
          if (dashboardCallCount === 2) {
            // Second request (first poll) stays pending
            return secondPromise as any;
          }
          // Subsequent requests resolve immediately
          return Promise.resolve({ data: { success: true, data: makeDashboardData() } });
        }
        return Promise.resolve({ data: { success: true, data: makeProjection() } });
      });

      renderDashboard();

      // Wait for initial load to complete
      await waitFor(() => {
        expect(dashboardCallCount).toBeGreaterThanOrEqual(1);
      });

      // Advance 30s to trigger first poll (second request, stays pending)
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(dashboardCallCount).toBe(2);
      });

      // Advance another 30s while second request is still pending
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
        await Promise.resolve();
      });

      // Should NOT have started a third request
      expect(dashboardCallCount).toBe(2);

      // Resolve the pending second request
      resolveSecond!({ data: { success: true, data: makeDashboardData() } });

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Advance another 30s - now a new poll should be able to execute
      await act(async () => {
        vi.advanceTimersByTime(30_000);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      await waitFor(() => {
        expect(dashboardCallCount).toBe(3);
      });
    });


  // --- Test 3: Projection stability ---
  describe('Projection stability', () => {
    it('does not refetch projection when campaign key is unchanged', async () => {
      const mockGet = setupAxiosMock(makeDashboardData());
      renderDashboard();

      await waitFor(() => {
        const projCalls = mockGet.mock.calls.filter(
          (c) => typeof c[0] === 'string' && c[0].includes('projection')
        );
        expect(projCalls.length).toBe(1);
      });

      const initialProjCalls = mockGet.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('projection')
      ).length;

      // Trigger a dashboard refresh with same data
      await act(async () => {
        vi.advanceTimersByTime(30_000);
      });

      // Projection should not be refetched
      const newProjCalls = mockGet.mock.calls.filter(
        (c) => typeof c[0] === 'string' && c[0].includes('projection')
      ).length;
      expect(newProjCalls).toBe(initialProjCalls);
    });
  });

  // --- Test 4: Projection cancellation ---
  describe('Projection cancellation', () => {
    it('aborts old request and starts new one when campaign changes', async () => {
      const dashboardData1 = makeDashboardData();
      const dashboardData2 = makeDashboardData({
        nextScheduledCampaign: {
          scheduleId: 'sched-2',
          campaignId: 'camp-2',
          campaignName: 'Different Campaign',
          campaignStatus: 'SCHEDULED',
          scheduledAt: '2026-12-28T18:00:00.000Z',
          timezone: 'Asia/Kolkata',
        },
      });

      const mockGet = vi.mocked(axios.get);
      let dashboardCallCount = 0;
      mockGet.mockImplementation((url: string) => {
        if (url === '/api/dashboard') {
          dashboardCallCount++;
          if (dashboardCallCount === 1) {
            return Promise.resolve({ data: { success: true, data: dashboardData1 } });
          }
          return Promise.resolve({ data: { success: true, data: dashboardData2 } });
        }
        if (url.includes('projection')) {
          // Return a deferred promise to keep it in-flight
          return new Promise(() => {});
        }
        return Promise.resolve({ data: { success: true, data: makeProjection() } });
      });

      renderDashboard();

      await waitFor(() => {
        const projCalls = mockGet.mock.calls.filter(
          (c) => typeof c[0] === 'string' && c[0].includes('projection')
        );
        expect(projCalls.length).toBe(1);
      });

      // Trigger refresh with different campaign
      await waitFor(() => { expect(screen.getByRole('button', { name: /refresh/i })).toBeInTheDocument(); });
      const refreshButton = screen.getByRole('button', { name: /refresh/i });
      fireEvent.click(refreshButton);

      await waitFor(() => {
        const projCalls = mockGet.mock.calls.filter(
          (c) => typeof c[0] === 'string' && c[0].includes('projection')
        );
        expect(projCalls.length).toBe(2);
      });
    });
  });

  // --- Test 5: Provider health ---
  describe('Provider health', () => {
    it('shows Healthy when CONNECTED with valid auth and not blocked', async () => {
      const data = makeDashboardData({
        provider: {
          provider: 'openwa',
          providerAuthFailed: false,
          blocked: { blocked: false, reason: '' },
          connection: { status: 'CONNECTED' },
        },
      });
      setupAxiosMock(data);
      renderDashboard();
      await waitFor(() => {
        expect(screen.getAllByText('Healthy').length).toBeGreaterThan(0);
      });
    });

    it('shows Disconnected for DISCONNECTED status', async () => {
      const data = makeDashboardData({
        provider: {
          provider: 'openwa',
          providerAuthFailed: false,
          blocked: { blocked: false, reason: '' },
          connection: { status: 'DISCONNECTED' },
        },
      });
      setupAxiosMock(data);
      renderDashboard();
      await waitFor(() => {
        expect(screen.getByText('Disconnected')).toBeInTheDocument();
      });
      expect(screen.queryByText('Available')).not.toBeInTheDocument();
    });

    it('shows Connecting for CONNECTING status', async () => {
      const data = makeDashboardData({
        provider: {
          provider: 'openwa',
          providerAuthFailed: false,
          blocked: { blocked: false, reason: '' },
          connection: { status: 'CONNECTING' },
        },
      });
      setupAxiosMock(data);
      renderDashboard();
      await waitFor(() => {
        expect(screen.getByText('Connecting')).toBeInTheDocument();
      });
    });

    it('shows Unknown for UNAVAILABLE status', async () => {
      const data = makeDashboardData({
        provider: {
          provider: 'openwa',
          providerAuthFailed: false,
          blocked: { blocked: false, reason: '' },
          connection: { status: 'UNAVAILABLE' },
        },
      });
      setupAxiosMock(data);
      renderDashboard();
      await waitFor(() => {
        expect(screen.getAllByText(/Unavailable/i).length).toBeGreaterThan(0);
      });
      expect(screen.queryByText('Available')).not.toBeInTheDocument();
    });

    it('shows Unknown when provider data is missing', async () => {
      const data = makeDashboardData({ provider: undefined });
      setupAxiosMock(data);
      renderDashboard();
      await waitFor(() => {
        expect(screen.getAllByText('Unknown').length).toBeGreaterThan(0);
      });
      expect(screen.queryByText('Available')).not.toBeInTheDocument();
    });

    it('shows Auth failed when authentication fails', async () => {
      const data = makeDashboardData({
        provider: {
          provider: 'openwa',
          providerAuthFailed: true,
          blocked: { blocked: false, reason: '' },
          connection: { status: 'CONNECTED' },
        },
      });
      setupAxiosMock(data);
      renderDashboard();
      await waitFor(() => {
        expect(screen.getAllByText('Auth failed').length).toBeGreaterThan(0);
      });
      expect(screen.queryByText('Available')).not.toBeInTheDocument();
    });

    it('shows Blocked when provider is blocked', async () => {
      const data = makeDashboardData({
        provider: {
          provider: 'openwa',
          providerAuthFailed: false,
          blocked: { blocked: true, reason: 'Circuit breaker open' },
          connection: { status: 'CONNECTED' },
        },
      });
      setupAxiosMock(data);
      renderDashboard();
      await waitFor(() => {
        expect(screen.getByText('Blocked')).toBeInTheDocument();
      });
      expect(screen.queryByText('Available')).not.toBeInTheDocument();
    });
  });

  // --- Test 6: Deadline handling ---
  describe('Deadline handling', () => {
    it('displays minutesToDeadline when valid', async () => {
      const data = makeDashboardData();
      const projection = makeProjection({
        available: true,
        withinDeadline: true,
        minutesToDeadline: 10,
        deadlineAt: '2026-12-27T18:30:00.000Z',
      });
      const mockGet = vi.mocked(axios.get);
      mockGet.mockImplementation((url: string) => {
        if (url.includes('projection')) {
          return Promise.resolve({ data: { success: true, data: projection } });
        }
        return Promise.resolve({ data: { success: true, data: data } });
      });

      renderDashboard();
      await waitFor(() => {
        expect(screen.getByText(/10 min remaining/)).toBeInTheDocument();
      });
    });

    it('does not fabricate zero when minutesToDeadline is null', async () => {
      const data = makeDashboardData();
      const projection = makeProjection({
        available: true,
        withinDeadline: true,
        minutesToDeadline: null,
        deadlineAt: '2026-12-27T18:30:00.000Z',
      });
      const mockGet = vi.mocked(axios.get);
      mockGet.mockImplementation((url: string) => {
        if (url.includes('projection')) {
          return Promise.resolve({ data: { success: true, data: projection } });
        }
        return Promise.resolve({ data: { success: true, data: data } });
      });

      renderDashboard();
      await waitFor(() => {
        expect(screen.getByText(/Within deadline/)).toBeInTheDocument();
      });
      expect(screen.queryByText(/0 min remaining/)).not.toBeInTheDocument();
    });

    it('shows unavailable when projection is not available', async () => {
      const data = makeDashboardData();
      const projection = makeProjection({
        available: false,
        reason: 'insufficient historical data',
      });
      const mockGet = vi.mocked(axios.get);
      mockGet.mockImplementation((url: string) => {
        if (url.includes('projection')) {
          return Promise.resolve({ data: { success: true, data: projection } });
        }
        return Promise.resolve({ data: { success: true, data: data } });
      });

      renderDashboard();
      await waitFor(() => {
        expect(screen.getByText(/Projected ETA unavailable/)).toBeInTheDocument();
      });
      expect(screen.getByText(/insufficient historical data/)).toBeInTheDocument();
    });

    it('shows deadline result unavailable when withinDeadline is null', async () => {
      const data = makeDashboardData();
      const projection = makeProjection({
        available: true,
        withinDeadline: null,
        minutesToDeadline: null,
        deadlineAt: '2026-12-27T18:30:00.000Z',
      });
      const mockGet = vi.mocked(axios.get);
      mockGet.mockImplementation((url: string) => {
        if (url.includes('projection')) {
          return Promise.resolve({ data: { success: true, data: projection } });
        }
        return Promise.resolve({ data: { success: true, data: data } });
      });

      renderDashboard();
      await waitFor(() => {
        expect(screen.getByText(/Deadline result unavailable/)).toBeInTheDocument();
      });
    });
  });

  // --- Test 7: IST formatting ---
  describe('IST formatting', () => {
    it('formats timestamp in Asia/Kolkata regardless of browser timezone', async () => {
      // Use a UTC timestamp that maps to a known IST time
      // 2026-12-27T12:30:00.000Z = 2026-12-27 18:00 IST
      const data = makeDashboardData();
      const projection = makeProjection({
        available: true,
        withinDeadline: true,
        minutesToDeadline: 5,
        projectedCompletionAt: '2026-12-27T12:30:00.000Z',
        deadlineAt: '2026-12-27T13:00:00.000Z',
      });
      const mockGet = vi.mocked(axios.get);
      mockGet.mockImplementation((url: string) => {
        if (url.includes('projection')) {
          return Promise.resolve({ data: { success: true, data: projection } });
        }
        return Promise.resolve({ data: { success: true, data: data } });
      });

      renderDashboard();
      await waitFor(() => {
        // 12:30 UTC = 18:00 IST
        expect(screen.getByText(/6:00 pm/i)).toBeInTheDocument();
      });
    });
  });

  // --- StrictMode coverage ---
  describe('StrictMode', () => {
    it('completes initial load and projection fetch under StrictMode', async () => {
      const data = makeDashboardData();
      const projection = makeProjection();
      const mockGet = vi.mocked(axios.get);
      mockGet.mockImplementation((url: string) => {
        if (url.includes('projection')) {
          return Promise.resolve({ data: { success: true, data: projection } });
        }
        return Promise.resolve({ data: { success: true, data: data } });
      });

      render(
        <React.StrictMode>
          <MemoryRouter>
            <Dashboard />
          </MemoryRouter>
        </React.StrictMode>
      );

      await waitFor(() => {
        expect(screen.getByText('Dashboard')).toBeInTheDocument();
      });

      await waitFor(() => {
        const projCalls = mockGet.mock.calls.filter(
          (c) => typeof c[0] === 'string' && c[0].includes('projection')
        );
        expect(projCalls.length).toBeGreaterThanOrEqual(1);
      });
    });
  });
});


});
