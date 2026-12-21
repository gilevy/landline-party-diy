# firmware/

Reserved for Builder. This contract bootstrap does not contain firmware, a dial plan, or a flash/OTA path.

There is no firmware build command. Do not flash a device from this draft. The device realtime messages are the proposed types in `shared/contracts/realtime.ts`. No socket transport is implemented, and accepting a hello does not mean the kit is connected.
