import React, { Suspense, lazy } from 'react';
import { createBrowserRouter, RouterProvider, Navigate, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider, createTheme } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import { AuthProvider, useAuth } from './context/AuthContext';
import { AppDialogProvider } from './context/AppDialogProvider';
import { FulfillmentLeaveGuardProvider } from './context/FulfillmentLeaveGuardContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ConnectionGate } from './components/ConnectionGate';
import { Loading } from './components/Loading';
import { Layout } from './components/Layout';
import { LoginPage } from './pages/Login';
import { brandColors } from './theme/brand';

const page = (loader: () => Promise<Record<string, unknown>>, name: string) =>
  lazy(async () => {
    const mod = await loader();
    const component = mod[name];
    if (typeof component !== 'function') {
      throw new Error(`Page export ${name} was not found`);
    }
    return { default: component as React.ComponentType };
  });

const DashboardPage = page(() => import('./pages/Dashboard'), 'DashboardPage');
const StoresPage = page(() => import('./pages/Stores'), 'StoresPage');
const RetailerDetailsPage = page(() => import('./pages/RetailerDetails'), 'RetailerDetailsPage');
const VendorsPage = page(() => import('./pages/Vendors'), 'VendorsPage');
const OrdersPage = page(() => import('./pages/Orders'), 'OrdersPage');
const ProductSummaryPage = page(() => import('./pages/ProductSummary'), 'ProductSummaryPage');
const OrderDetailsPage = page(() => import('./pages/OrderDetails'), 'OrderDetailsPage');
const OrderShortfallsPage = page(() => import('./pages/OrderShortfalls'), 'OrderShortfallsPage');
const PurchaseInvoicesPage = page(() => import('./pages/PurchaseInvoices'), 'PurchaseInvoicesPage');
const PurchaseShortListPage = page(() => import('./pages/PurchaseShortList'), 'PurchaseShortListPage');
const PurchaseOrderDraftsPage = page(() => import('./pages/PurchaseOrderDrafts'), 'PurchaseOrderDraftsPage');
const CreatePurchaseInvoicePage = page(() => import('./pages/CreatePurchaseInvoice'), 'CreatePurchaseInvoicePage');
const PurchaseInvoiceDetailsPage = page(() => import('./pages/PurchaseInvoiceDetails'), 'PurchaseInvoiceDetailsPage');
const PurchaseInvoiceIngestPage = page(() => import('./pages/PurchaseInvoiceIngest'), 'PurchaseInvoiceIngestPage');
const InventoryPage = page(() => import('./pages/Inventory'), 'InventoryPage');
const StockUpdatePage = page(() => import('./pages/StockUpdate'), 'StockUpdatePage');
const MedicineDetailsPage = page(() => import('./pages/MedicineDetails'), 'MedicineDetailsPage');
const InvoicesPage = page(() => import('./pages/Invoices'), 'InvoicesPage');
const BannersPage = page(() => import('./pages/Banners'), 'BannersPage');
const OffersPage = page(() => import('./pages/Offers'), 'OffersPage');
const SalesOfficersPage = page(() => import('./pages/SalesOfficers'), 'SalesOfficersPage');
const AreaManagersPage = page(() => import('./pages/AreaManagers'), 'AreaManagersPage');
const SoVisitsPage = page(() => import('./pages/SoVisits'), 'SoVisitsPage');
const DailyPerformancePage = page(() => import('./pages/DailyPerformance'), 'DailyPerformancePage');
const PerformancePage = page(() => import('./pages/Performance'), 'PerformancePage');
const NrxRegisterPage = page(() => import('./pages/NrxRegister'), 'NrxRegisterPage');
const OperationsUsersPage = page(() => import('./pages/OperationsUsers'), 'OperationsUsersPage');
const OperationsPage = page(() => import('./pages/Operations'), 'OperationsPage');
const PendingRetailersPage = page(() => import('./pages/PendingRetailers'), 'PendingRetailersPage');
const ExpiryReturnsPage = page(() => import('./pages/ExpiryReturns'), 'ExpiryReturnsPage');
const OrderReturnsPage = page(() => import('./pages/OrderReturns'), 'OrderReturnsPage');
const ProductDemandsPage = page(() => import('./pages/ProductDemandsPage'), 'ProductDemandsPage');
const CreditNotesPage = page(() => import('./pages/CreditNotes'), 'CreditNotesPage');
const MarginReportPage = page(() => import('./pages/MarginReport'), 'MarginReportPage');
const OfferMarginListPage = page(() => import('./pages/OfferMarginList'), 'OfferMarginListPage');
const RetailerIncentivesPage = page(() => import('./pages/RetailerIncentives'), 'RetailerIncentivesPage');
const RetailerDiscountSalesPage = page(() => import('./pages/RetailerDiscountSales'), 'RetailerDiscountSalesPage');
const StoreReceivablesPage = page(() => import('./pages/StoreReceivables'), 'StoreReceivablesPage');
const SoReceivablesPage = page(() => import('./pages/SoReceivables'), 'SoReceivablesPage');
const StoreLedgerPage = page(() => import('./pages/StoreLedger'), 'StoreLedgerPage');
const VendorLedgerPage = page(() => import('./pages/VendorLedger'), 'VendorLedgerPage');
const AccountsPage = page(() => import('./pages/Accounts'), 'AccountsPage');
const PaymentRequestsPage = page(() => import('./pages/PaymentRequests'), 'PaymentRequestsPage');
const SoCashPage = page(() => import('./pages/SoCash'), 'SoCashPage');
const SupportTicketsPage = page(() => import('./pages/SupportTickets'), 'SupportTicketsPage');
const IncidentsPage = page(() => import('./pages/Incidents'), 'IncidentsPage');
const HomeFeedPage = page(() => import('./pages/HomeFeed'), 'HomeFeedPage');
const RetailerAppPage = page(() => import('./pages/RetailerApp'), 'RetailerAppPage');
const PurchaseListsPage = page(() => import('./pages/PurchaseLists'), 'PurchaseListsPage');
const PurchaseKpisPage = page(() => import('./pages/PurchaseKpis'), 'PurchaseKpisPage');
const LiveStocksPage = page(() => import('./pages/LiveStocks'), 'LiveStocksPage');
const PurchaseReturnsPage = page(() => import('./pages/PurchaseReturns'), 'PurchaseReturnsPage');
const CreatePurchaseReturnPage = page(() => import('./pages/CreatePurchaseReturn'), 'CreatePurchaseReturnPage');
const PurchaseReturnDetailsPage = page(() => import('./pages/PurchaseReturnDetails'), 'PurchaseReturnDetailsPage');
const MedicineDemandPage = page(() => import('./pages/MedicineDemand'), 'MedicineDemandPage');
const GstDashboardPage = page(() => import('./pages/gst/GstDashboard'), 'GstDashboardPage');
const GstSettingsPage = page(() => import('./pages/gst/GstSettings'), 'GstSettingsPage');
const GstGstr1Page = page(() => import('./pages/gst/GstGstr1'), 'GstGstr1Page');
const GstGstr3bPage = page(() => import('./pages/gst/GstGstr3b'), 'GstGstr3bPage');
const GstItcPage = page(() => import('./pages/gst/GstItc'), 'GstItcPage');
const GstEinvoicePage = page(() => import('./pages/gst/GstEinvoice'), 'GstEinvoicePage');
const GstSlabReportPage = page(() => import('./pages/gst/GstSlabReport'), 'GstSlabReportPage');

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
      // Reuse cached data across navigation instead of re-reading whole Firestore
      // collections on every mount. Mutations still invalidate their query keys,
      // so writes always show fresh data.
      staleTime: 5 * 60 * 1000, // 5 minutes
      gcTime: 30 * 60 * 1000, // keep unused data cached for 30 minutes
    },
  },
});

const theme = createTheme({
  palette: {
    primary: {
      main: brandColors.teal,
      dark: '#008f85',
      light: '#33b9af',
      contrastText: '#ffffff',
    },
    secondary: {
      main: brandColors.navy,
      dark: '#091336',
      light: '#3d4a70',
      contrastText: '#ffffff',
    },
  },
});

const ProtectedRoute: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { loading, panelRole, homePath, canAccessPath } = useAuth();
  const location = useLocation();

  if (loading) {
    return <Loading message="Checking authentication..." />;
  }

  if (!panelRole) {
    return <Navigate to="/login" replace />;
  }

  if (!canAccessPath(location.pathname)) {
    return <Navigate to={homePath} replace />;
  }

  return <>{children}</>;
};

const withLayout = (page: React.ReactNode) => (
  <ProtectedRoute>
    <Layout>
      <Suspense fallback={<Loading message="Loading page..." />}>{page}</Suspense>
    </Layout>
  </ProtectedRoute>
);

const router = createBrowserRouter([
  { path: '/login', element: <LoginPage /> },
  { path: '/', element: withLayout(<DashboardPage />) },
  { path: '/support', element: withLayout(<SupportTicketsPage />) },
  { path: '/incidents', element: withLayout(<IncidentsPage />) },
  { path: '/stores', element: withLayout(<StoresPage />) },
  { path: '/stores/:storeId', element: withLayout(<RetailerDetailsPage />) },
  { path: '/store-receivables', element: withLayout(<StoreReceivablesPage />) },
  { path: '/so-receivables', element: withLayout(<SoReceivablesPage />) },
  { path: '/so-cash', element: withLayout(<SoCashPage />) },
  { path: '/store-ledger', element: withLayout(<StoreLedgerPage />) },
  { path: '/vendor-ledger', element: withLayout(<VendorLedgerPage />) },
  { path: '/accounts', element: withLayout(<AccountsPage />) },
  { path: '/payment-requests', element: withLayout(<PaymentRequestsPage />) },
  { path: '/vendors', element: withLayout(<VendorsPage />) },
  { path: '/orders', element: withLayout(<OrdersPage />) },
  { path: '/orders/product-summary', element: withLayout(<ProductSummaryPage />) },
  { path: '/order-shortfalls', element: withLayout(<OrderShortfallsPage />) },
  { path: '/orders/:orderId', element: withLayout(<OrderDetailsPage />) },
  { path: '/operations', element: withLayout(<OperationsPage />) },
  { path: '/purchases', element: withLayout(<PurchaseInvoicesPage />) },
  { path: '/purchases/new', element: withLayout(<CreatePurchaseInvoicePage />) },
  { path: '/purchases/import-pdf', element: <Navigate to="/purchases/ingest" replace /> },
  { path: '/purchases/ingest', element: withLayout(<PurchaseInvoiceIngestPage />) },
  { path: '/purchases/ingest/:draftId', element: withLayout(<PurchaseInvoiceIngestPage />) },
  { path: '/purchases/short-list', element: withLayout(<PurchaseShortListPage />) },
  { path: '/purchases/kpis', element: withLayout(<PurchaseKpisPage />) },
  { path: '/purchases/order-drafts', element: withLayout(<PurchaseOrderDraftsPage />) },
  { path: '/purchases/:invoiceId/edit', element: withLayout(<CreatePurchaseInvoicePage />) },
  { path: '/purchases/:invoiceId', element: withLayout(<PurchaseInvoiceDetailsPage />) },
  { path: '/inventory', element: withLayout(<InventoryPage />) },
  { path: '/inventory/:medicineId', element: withLayout(<MedicineDetailsPage />) },
  { path: '/inventory/stock-update', element: withLayout(<StockUpdatePage />) },
  { path: '/invoices', element: withLayout(<InvoicesPage />) },
  { path: '/credit-notes', element: withLayout(<CreditNotesPage />) },
  { path: '/banners', element: withLayout(<BannersPage />) },
  { path: '/offers', element: withLayout(<OffersPage />) },
  { path: '/home-feed', element: withLayout(<HomeFeedPage />) },
  { path: '/retailer-app', element: withLayout(<RetailerAppPage />) },
  { path: '/sales-officers', element: withLayout(<SalesOfficersPage />) },
  { path: '/area-managers', element: withLayout(<AreaManagersPage />) },
  { path: '/so-visits', element: withLayout(<SoVisitsPage />) },
  { path: '/daily-performance', element: withLayout(<DailyPerformancePage />) },
  { path: '/performance', element: withLayout(<PerformancePage />) },
  { path: '/nrx-register', element: withLayout(<NrxRegisterPage />) },
  { path: '/operations-users', element: withLayout(<OperationsUsersPage />) },
  { path: '/pending-retailers', element: withLayout(<PendingRetailersPage />) },
  { path: '/expiry-returns', element: withLayout(<ExpiryReturnsPage />) },
  { path: '/order-returns', element: withLayout(<OrderReturnsPage />) },
  { path: '/purchase-returns', element: withLayout(<PurchaseReturnsPage />) },
  { path: '/purchase-returns/new', element: withLayout(<CreatePurchaseReturnPage />) },
  { path: '/purchase-returns/:returnId', element: withLayout(<PurchaseReturnDetailsPage />) },
  { path: '/margin', element: withLayout(<MarginReportPage />) },
  { path: '/offer-margin', element: withLayout(<OfferMarginListPage />) },
  { path: '/retailer-incentives', element: withLayout(<RetailerIncentivesPage />) },
  { path: '/retailer-discount-sales', element: withLayout(<RetailerDiscountSalesPage />) },
  { path: '/medicine-demand', element: withLayout(<MedicineDemandPage />) },
  { path: '/product-demands', element: withLayout(<ProductDemandsPage />) },
  { path: '/purchase-lists', element: withLayout(<PurchaseListsPage />) },
  { path: '/live-stocks', element: withLayout(<LiveStocksPage />) },
  { path: '/gst', element: withLayout(<GstDashboardPage />) },
  { path: '/gst/slab-sales', element: withLayout(<GstSlabReportPage />) },
  { path: '/gst/gstr-1', element: withLayout(<GstGstr1Page />) },
  { path: '/gst/gstr-3b', element: withLayout(<GstGstr3bPage />) },
  { path: '/gst/itc', element: withLayout(<GstItcPage />) },
  { path: '/gst/e-invoice', element: withLayout(<GstEinvoicePage />) },
  { path: '/gst/settings', element: withLayout(<GstSettingsPage />) },
]);

function App() {
  return (
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider theme={theme}>
          <CssBaseline />
          <ConnectionGate />
          <AppDialogProvider>
            <FulfillmentLeaveGuardProvider>
              <AuthProvider>
                <RouterProvider router={router} />
              </AuthProvider>
            </FulfillmentLeaveGuardProvider>
          </AppDialogProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </ErrorBoundary>
  );
}

export default App;
