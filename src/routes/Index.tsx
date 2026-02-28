import {KeyIcon, MicrophoneIcon, MicrophoneSlashIcon} from "@phosphor-icons/react";
import {type CSSProperties, type ReactNode, useEffect, useMemo, useState} from "react";
import UINote from "./UINote.tsx";
import {GeminiLiveSession} from "./GeminiLiveSession.ts";

const test_tools = [
    {
        "name": "new_temporary_note",
        "description": "Crée une note temporaire sur l'écran de l'utilisateur. Utile pour afficher un élément, un contenu, une explication, ou tout autre contenu pertinent. HTML accepté.",
        "parameters": {
            "type": "object",
            "properties": {
                "title": {
                    "type": "string"
                },
                "content": {
                    "type": "string"
                }
            },
            "required": [
                "title",
                "content"
            ],
            "propertyOrdering": [
                "title",
                "content"
            ]
        }
    },
    {
        "name": "upscale_last_note",
        "description": "Agrandi la dernière note créée"
    }
]

type Note = {
    name: string,
    content: string | ReactNode,
    isTemporary?: boolean,
    style?: CSSProperties
}

export default function Index() {
    const [running, setRunning] = useState(false);
    const [notes, setNotes] = useState<Note[]>([])
    const [session, setSession] = useState<GeminiLiveSession | null>(null);
    const [apiKey, setApiKey] = useState("");
    const hasApiKey = useMemo(() => !!apiKey, [apiKey])

    function addNote(note: Note) {
        setNotes([...notes, note])
    }

    function inputApi() {
        const newKey = prompt("Enter your API Key here :") || "";
        setApiKey(newKey)
        if (newKey) {
            localStorage.setItem("apiKey", newKey)
            setNotes([]);
        }
    }

    function askForApiKey() {
        addNote({
            name: "Load your API key",
            content: <>
                <span className={"title"}>Oups</span>
                <p>
                    Your API Key is missing !<br/>
                    Get one on ... and click on the button bellow to load Majordome !<br/>
                </p>
                <p>
                    <button onMouseUp={inputApi}>Load my API Key</button>
                </p>
            </>
        })
    }

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setApiKey(localStorage.getItem("apiKey") || "");
    }, []);

    useEffect(() => {
        if (hasApiKey) {
            const session = new GeminiLiveSession({
                apiKey,
                tools: [{ functionDeclarations: test_tools }],
                preshootMessage: "- Début du prompt Serveur - Tu es un assistant appelé 'Majordome', tu aides l'utilisateur à accomplir ses tâches. Dis directement bonjour pour commencer. Commences à parler anglais jusqu'à ce que tu reconnaisses la langue de l'utilisateur - Fin du prompt Serveur -"
            });

            session.on("tool:call", (call) => {
                if (call.name == "new_temporary_note") {
                    const tCall = (call.args as {title: string, content: string});
                    addNote({
                        name: tCall["title"],
                        content: <div dangerouslySetInnerHTML={{ __html: tCall["content"] }}></div>,
                    })
                } else if (call.name == "upscale_last_note") {
                    const oldNotes = notes;
                    if(oldNotes.at(-1)) oldNotes.at(-1)!.style = {
                        transform: "upscale(1.3)"
                    }
                    setNotes(oldNotes)
                }
            })
                .on("session:start", () => {
                    setRunning(true)
                })
                .on("session:stop", () => {
                    setRunning(false)
                })

            // eslint-disable-next-line react-hooks/set-state-in-effect
            setSession(session);
            return () => {
                session.stop();
                session.offAll();
            };
        } else {
            return () => {};
        }
    }, [apiKey]);

    const toggle = async () => {
        if (session?.isRunning) {
            await session.stop();
        } else {
            await session?.start();
        }
    };

    return <>
        <div id="background">
            <div className="logo">
                Majordome
            </div>
        </div>
        <div id="window-manager">
            {/*<div className="window temporary">
                <span className={"title"}>
                    Page temporaire
                </span>
                <span className={"content"}>
                    Avec du contenu
                </span>
            </div>*/}
            {notes.map(n => {
                return <UINote key={n.name} style={n.style || {}}>
                    <div className="title">
                        {n.name}
                    </div>
                    <div>
                        {n.content}
                    </div>
                </UINote>
            })}
        </div>

        <div id="front-layer">
            <div className={"mic " + (session?.isRunning ? "hearing" : "")} onClick={hasApiKey ? toggle : askForApiKey}>
                {  !hasApiKey && <KeyIcon weight={"fill"}/>}
                {  running && hasApiKey && <MicrophoneIcon weight={"fill"}/>}
                { !running && hasApiKey && <MicrophoneSlashIcon weight={"fill"}/>}
            </div>
        </div>
    </>
}