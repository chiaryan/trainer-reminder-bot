import google = require('@googleapis/calendar')
import baileys = require('baileys')
import { pino } from 'pino'
import qrcode = require('qrcode')
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'crypto'
import assert from 'assert'
import dotenv from 'dotenv'

dotenv.config()
const API_KEY = process.env.GOOGLE_API_KEY

const calendar = google.calendar({
    version: 'v3',
    auth: API_KEY,
    http2: true
});

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const dateFormatter = Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit', 
    minute: '2-digit', 
    timeZone: '+08:00'
})

const logger = pino({ level: 'debug', msgPrefix: '### ', transport: {target: 'pino-pretty'} });

async function makeWatsapps(auth: baileys.AuthenticationState, setAuth: (arg: Partial<baileys.AuthenticationCreds>) => void): Promise<baileys.WASocket> {
    function createNewConnection(res: (s: baileys.WASocket) => void) {
        const sock = baileys.makeWASocket({
            auth: {
                creds: auth.creds,
                keys: baileys.makeCacheableSignalKeyStore(auth.keys)
            },
            syncFullHistory: false,
        })
        sock.ev.on('creds.update', setAuth)
    
        sock.ev.on('connection.update', ({ connection, qr, lastDisconnect }) => {
            // logger.debug(connection);
            if (connection == 'close') {
                // logger.debug(lastDisconnect.error);
                createNewConnection(res)
            } else if (connection == 'open') {
                res(sock)
            } else if (qr) {
                qrcode.toString(qr, {type: 'terminal'}).then(console.log);
            }
            
        })
    }
    return new Promise((res, rej) => {
        createNewConnection(res)
    })
}

const db = new DatabaseSync('./data.db');
const getTrainerInfoQuery = db.prepare("SELECT * FROM Trainers;")
const querySessionByEventId = db.prepare('SELECT * FROM Sessions WHERE googleEventId = ?')
const insertSession = db.prepare('INSERT INTO Sessions(id, googleEventId, calendar, name, start, end) VALUES ($id, $eventid, $calendarid, $name, $start, $end)')
const insertReminder = db.prepare('INSERT INTO Reminders(session, durationBefore, acknowledged) VALUES ($id, $dur, 2)')


;
(async function() {
    const { state: auth, saveCreds: setAuth } = await baileys.useMultiFileAuthState('cred')
    const client = await makeWatsapps(auth, setAuth);

    setInterval(() => {
        getTrainerInfoQuery.all().forEach(async ({googleCalendarId: calendarId, name, contact, ...all}) => {
            assert(typeof(calendarId) == 'string', typeof(calendarId));
            assert(typeof(name) == 'string');
            assert(typeof(contact) == 'string');
            const events = (await calendar.events.list({calendarId})).data.items

            events.forEach(event => {
                if (!querySessionByEventId.get(event.id)) {
                    const start = Date.parse(event.start.dateTime)
                    const end = Date.parse(event.end.dateTime)
                    assert(!Number.isNaN(start))
                    assert(!Number.isNaN(end))
                    insertSession.run({
                        '$id': randomUUID(),
                        '$eventid': event.id,
                        '$calendarid': calendarId, 
                        '$name': event.summary,
                        '$start': start,
                        '$end': end
                    })
                }
            })

            events.forEach(event => {
                const sessionId = querySessionByEventId.get(event.id).id
                assert(typeof sessionId == 'string')
                const start = new Date(event.start.dateTime)
                const diff = start.valueOf() - Date.now();
                {
                    for (const dur of [7 * DAY, 23 * HOUR, 2 * HOUR]) {
                        const is0 = diff - dur;
                        if (0 <= is0 && is0 < 9.9 * SECOND) {
                            client.sendMessage(`${contact}@s.whatsapp.net`, {text: `${name}, you have a training ${event.summary} at ${dateFormatter.format(start)}. Type 'Y' to acknowledge.`})

                            const responseHandler: (arg: {
                                messages: baileys.WAMessage[];
                                type: baileys.MessageUpsertType;
                                requestId?: string;
                            }) => void = msgs => {
                                const message = msgs.messages[0];
                                
                                if (message.key?.remoteJid == `${contact}@s.whatsapp.net` && message.message?.conversation == 'Y') {
                                    client.sendMessage(`${contact}@s.whatsapp.net`, {text: `Thanks.`})
                                    insertReminder.run({
                                        '$id': sessionId,
                                        '$dur': dur,
                                    })
                                    client.ev.off('messages.upsert', responseHandler)
                                    timeout.close()
                                }
                            }

                            const timeout = setTimeout(() => {
                                logger.debug('timeout')
                                client.ev.off('messages.upsert', responseHandler)
                            }, 20 * MINUTE);

                            client.ev.on('messages.upsert', responseHandler)
                            break;
                        }
                    }
                    
                }

            });
        })
    }, 10 * SECOND)

    

    
})()
