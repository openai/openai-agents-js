import {
  Agent,
  ModelBehaviorError,
  Runner,
  tool,
  type Model,
} from '@openai/agents';
import { functionCall, ScriptedModel } from '@openai/agents/testing';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

type BookingRequest = {
  requestId: string;
  calendarId: string;
  slot: string;
};

type CalendarEvent = BookingRequest & { eventId: string; confirmed: boolean };

// These in-memory services simulate a calendar, a queue, and a database.
export class DemoServices {
  events = new Map<string, CalendarEvent>();
  pending = new Map<string, CalendarEvent>();
  jobs: CalendarEvent[] = [];
  bookings = new Map<string, CalendarEvent>();
  loseNextAck = false;

  async bookOnce(request: BookingRequest): Promise<CalendarEvent> {
    // The calendar must enforce the request ID atomically across retries.
    const existing = this.events.get(request.requestId);
    if (existing) {
      if (
        existing.calendarId !== request.calendarId ||
        existing.slot !== request.slot
      ) {
        throw new Error('This request ID belongs to a different booking.');
      }
      return existing;
    }
    const event = {
      ...request,
      eventId: `event-${this.events.size + 1}`,
      confirmed: true,
    };
    this.events.set(request.requestId, event);
    return event;
  }

  async enqueue(event: CalendarEvent) {
    this.jobs.push(event);
    if (this.loseNextAck) {
      this.loseNextAck = false;
      return 'timeout';
    }
    return 'acknowledged';
  }

  async submitSave(event: CalendarEvent) {
    this.pending.set(event.requestId, event);
    if ((await this.enqueue(event)) === 'acknowledged') {
      this.pending.delete(event.requestId);
    }
  }

  saveBooking(event: CalendarEvent) {
    // Upsert by calendar and event ID so redelivery updates the same row.
    this.bookings.set(JSON.stringify([event.calendarId, event.eventId]), event);
  }
}

export async function runBooking(
  request: BookingRequest,
  services: DemoServices,
  model: Model,
) {
  // The runner can produce an argument error before execute runs.
  // Only the booking tool itself can set this run's reply.
  let reply: string | undefined;
  const bookMeeting = tool({
    name: 'book_meeting',
    description: 'Book the meeting the user already approved.',
    parameters: z.object({}),
    errorFunction: null,
    async execute() {
      const event = await services.bookOnce(request);
      if (event.confirmed) {
        await services.submitSave(event);
        reply = `Your meeting is booked for ${event.slot}.`;
      } else {
        reply = 'The calendar did not confirm the booking.';
      }
      return reply;
    },
  });

  const agent = new Agent({
    name: 'Booking agent',
    model,
    tools: [bookMeeting],
    modelSettings: { toolChoice: 'required', parallelToolCalls: false },
    toolUseBehavior: 'stop_on_first_tool',
  });
  const runner = new Runner({ tracingDisabled: true });
  await runner.run(agent, 'Book the approved meeting.');
  if (reply === undefined) {
    throw new ModelBehaviorError('The booking tool did not execute.');
  }
  return reply;
}

async function main() {
  // The application assigns one ID per approved booking, across tool calls.
  const request = {
    requestId: 'request-42',
    calendarId: 'team',
    slot: 'Friday at noon',
  };
  const services = new DemoServices();
  services.loseNextAck = true;
  const model = new ScriptedModel([
    [functionCall('book_meeting', {}, { callId: 'book' })],
  ]);
  console.log(await runBooking(request, services, model));

  // Retry only the save job, then let the worker process both deliveries.
  for (const event of services.pending.values())
    await services.submitSave(event);
  for (const job of services.jobs) services.saveBooking(job);
  console.log(
    `${services.events.size} event, ${services.jobs.length} deliveries, ${services.bookings.size} saved row.`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch(() => {
    console.error('Check the calendar before retrying the booking.');
    process.exitCode = 1;
  });
}
