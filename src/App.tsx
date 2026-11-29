import React from 'react';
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
import { DashboardPage } from './pages/Dashboard';
import { StoresPage } from './pages/Stores';
import { RetailerDetailsPage } from './pages/RetailerDetails';
import { VendorsPage } from './pages/Vendors';
import { OrdersPage } from './pages/Orders';
import { OrderDetailsPage } from './pages/OrderDetails';
import { OrderShortfallsPage } from './pages/OrderShortfalls';
import { PurchaseInvoicesPage } from './pages/PurchaseInvoices';
import { PurchaseShortListPage } from './pages/PurchaseShortList';
import { PurchaseOrderDraftsPage } from './pages/PurchaseOrderDrafts';
import { CreatePurchaseInvoicePage } from './pages/CreatePurchaseInvoice';
import { PurchaseInvoiceDetailsPage } from './pages/PurchaseInvoiceDetails';
import { PurchaseInvoiceIngestPage } from './pages/PurchaseInvoiceIngest';
import { InventoryPage } from './pages/Inventory';
import { StockUpdatePage } from './pages/StockUpdate';
import { MedicineDetailsPage } from './pages/MedicineDetails';
import { InvoicesPage } from './pages/Invoices';
import { BannersPage } from './pages/Banners';
import { OffersPage } from './pages/Offers';
import { SalesOfficersPage } from './pages/SalesOfficers';
import { AreaManagersPage } from './pages/AreaManagers';
import { SoVisitsPage } from './pages/SoVisits';
import { DailyPerformancePage } from './pages/DailyPerformance';
import { PerformancePage } from './pages/Performance';
import { NrxRegisterPage } from './pages/NrxRegister';
import { OperationsUsersPage } from './pages/OperationsUsers';
import { OperationsPage } from './pages/Operations';
import { PendingRetailersPage } from './pages/PendingRetailers';
import { ExpiryReturnsPage } from './pages/ExpiryReturns';
import { OrderReturnsPage } from './pages/OrderReturns';
import { ProductDemandsPage } from './pages/ProductDemandsPage';
import { CreditNotesPage } from './pages/CreditNotes';
import { MarginReportPage } from './pages/MarginReport';
import { OfferMarginListPage } from './pages/OfferMarginList';
import { RetailerIncentivesPage } from './pages/RetailerIncentives';
import { RetailerDiscountSalesPage } from './pages/RetailerDiscountSales';
import { StoreReceivablesPage } from './pages/StoreReceivables';
import { SoReceivablesPage } from './pages/SoReceivables';
import { StoreLedgerPage } from './pages/StoreLedger';
import { VendorLedgerPage } from './pages/VendorLedger';
import { AccountsPage } from './pages/Accounts';
import { PaymentRequestsPage } from './pages/PaymentRequests';
import { SoCashPage } from './pages/SoCash';
import { SupportTicketsPage } from './pages/SupportTickets';
import { IncidentsPage } from './pages/Incidents';
import { HomeFeedPage } from './pages/HomeFeed';
import { RetailerAppPage } from './pages/RetailerApp';
import { PurchaseListsPage } from './pages/PurchaseLists';
import { PurchaseKpisPage } from './pages/PurchaseKpis';
import { LiveStocksPage } from './pages/LiveStocks';
import { PurchaseReturnsPage } from './pages/PurchaseReturns';
import { CreatePurchaseReturnPage } from './pages/CreatePurchaseReturn';
import { PurchaseReturnDetailsPage } from './pages/PurchaseReturnDetails';
import { MedicineDemandPage } from './pages/MedicineDemand';
import { brandColors } from './theme/brand';
import { GstDashboardPage } from './pages/gst/GstDashboard';
import { GstSettingsPage } from './pages/gst/GstSettings';
import { GstGstr1Page } from './pages/gst/GstGstr1';
import { GstGstr3bPage } from './pages/gst/GstGstr3b';
import { GstItcPage } from './pages/gst/GstItc';
import { GstEinvoicePage } from './pages/gst/GstEinvoice';
import { GstSlabReportPage } from './pages/gst/GstSlabReport';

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
    <Layout>{page}</Layout>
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
