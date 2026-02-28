import React, {useEffect, useRef, useState, type ReactNode, type CSSProperties} from "react";
import {XIcon} from "@phosphor-icons/react";

type UINoteType = {
    children: ReactNode,
    initialPositionX?: number,
    initialPositionY?: number,
    style: CSSProperties
}

export default function UINote({
                                    children,
                                    initialPositionX = 0,
                                    initialPositionY = 0,
                                    style = {}
                               }: UINoteType) {
    const [alive, setAlive] = useState(true);
    const [xPosition, setXPosition] = useState(initialPositionX);
    const [yPosition, setYPosition] = useState(initialPositionY);
    const thisElement = useRef<HTMLDivElement>(null);
    const [startX, setStartX] = useState(0);
    const [startY, setStartY] = useState(0);
    const [isDragging, setIsDragging] = useState(false);

    function window_Close() {
        console.log("close")
        setAlive(false)
    }

    useEffect(() => {
        const sw = document.documentElement.clientWidth, sh = document.documentElement.clientHeight;
        console.log(sw, sh)
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setXPosition(sw / 2)
        setYPosition(sh / 2)
        setStartX(sw / 2)
        setStartY(sh / 2)
    }, []);

    function windowDrag_Down(e: React.MouseEvent<HTMLDivElement, MouseEvent>) {
        setIsDragging(true)
        setStartX(e.clientX)
        setStartY(e.clientY)
        if(!thisElement.current) return;

        thisElement.current.parentElement!.append(thisElement.current)
    }

    function windowDrag_Move(ev: {clientX: number, clientY: number}): void {
        if(!isDragging) return;
        const sX = startX, sY = startY;
        const dx: number = ev.clientX - sX
        const dy: number = ev.clientY - sY
        setStartX(ev.clientX)
        setStartY(ev.clientY)
        setXPosition(xPosition + dx)
        setYPosition(yPosition + dy)
    }

    function windowDrag_Up(): void {
        setIsDragging(false)
    }
    return alive && <div ref={thisElement} className={"window"} style={{...style,
        top: yPosition, left: xPosition,
    }} onMouseOut={windowDrag_Up} onMouseDown={windowDrag_Down}
                         onMouseMove={windowDrag_Move}
                         onMouseUp={windowDrag_Up}>
        <div className="close-button" onMouseDown={window_Close}>
            <XIcon weight={"bold"}/>
        </div>
        {children}
    </div>
}