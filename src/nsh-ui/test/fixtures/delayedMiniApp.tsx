import "../../App";
import { host } from "nsh";
import { registerMiniAppSendInterceptor } from "../../src/state";

registerMiniAppSendInterceptor(input => host.call<boolean>("openbitfun.miniAppSend", input, { timeout: 0 }));
