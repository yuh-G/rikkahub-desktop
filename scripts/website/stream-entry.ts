import { StreamRevealEngine } from "../../web-ui/app/lib/stream-reveal-engine";
import { StreamFadeController } from "../../web-ui/app/lib/stream-logarithmic-fade";
import { FollowTrajectoryController } from "../../web-ui/app/lib/stream-follow-trajectory";
import { getStreamFrameCoordinator } from "../../web-ui/app/lib/stream-frame-coordinator";

Object.assign(window, {
  RikkaMotion: { StreamRevealEngine, StreamFadeController, FollowTrajectoryController, getStreamFrameCoordinator },
});
