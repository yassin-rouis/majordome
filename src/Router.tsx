import {HashRouter, Route, Routes} from "react-router";
import Index from "./routes/Index";
import "./assets/styles/main.css"

function Router() {
  return (
    <HashRouter>
      <Routes>
        <Route index element={<Index/>}/>
      </Routes>
    </HashRouter>
  )
}

export default Router
