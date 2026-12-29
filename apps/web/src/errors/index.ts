export {
  ApiRequestError,
  buildTailscaleConnectError,
  normalizeAppError,
  splitRawErrorMessage,
  type NormalizedAppError,
  type ReportErrorOptions,
  type TailscaleConnectProbeOutcome,
} from "./api-error";

export {
  clearAllErrors,
  dismissErrorModal,
  dismissErrorToast,
  getErrorStoreSnapshot,
  openErrorModal,
  promoteToastToModal,
  pushErrorToast,
  reportError,
  subscribeErrorStore,
  useErrorStore,
  type ErrorStoreState,
} from "./error-store";

export {
  ErrorPresenter,
  InlineErrorAlert,
  type InlineErrorAlertProps,
} from "./ErrorPresenter";
