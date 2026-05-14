import fp from "fastify-plugin";
import { EventBus } from "../events/event-bus.js";

/**
 * Event bus plugin. Constructs the single EventBus instance and decorates it
 * onto the app. Registered early so it closes late — every other plugin's
 * onClose hook can still emit shutdown events into a live bus.
 */
export const eventBusPlugin = fp(
  (app, _opts, done) => {
    const bus = new EventBus({ bufferSize: app.config.eventBufferSize });

    // Subscriber callback failures are isolated by the bus; surface them in logs.
    bus.setErrorSink((err) => {
      app.log.error({ err }, "event subscriber callback threw");
    });

    app.decorate("events", bus);
    app.log.info({ bufferSize: app.config.eventBufferSize }, "event bus ready");
    done();
  },
  { name: "event-bus" },
);
