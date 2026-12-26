import { serve } from "./server";
import { outboundService } from "./server/OutboundService";

serve(outboundService);
