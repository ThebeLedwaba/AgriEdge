import { Component } from "react";
import GreenhouseDashboard from "./components/GreenhouseDashboard";

class DashboardErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error) {
    return {
      hasError: true,
      message: error?.message || "Unexpected dashboard rendering error",
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div
          style={{
            minHeight: "100vh",
            background: "#0b0e14",
            color: "#e2e8f0",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "2rem",
            textAlign: "center",
          }}
        >
          <h1 style={{ margin: "0 0 0.5rem", fontSize: "1.5rem", color: "#f87171" }}>
            AgriEdge UI Error
          </h1>
          <p style={{ margin: "0 0 1.25rem", color: "#94a3b8", maxWidth: "460px" }}>
            {this.state.message}
          </p>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              background: "#2563eb",
              color: "#fff",
              border: "none",
              borderRadius: "6px",
              padding: "10px 18px",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            Reload Dashboard
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function App() {
  return (
    <DashboardErrorBoundary>
      <GreenhouseDashboard />
    </DashboardErrorBoundary>
  );
}

export default App;
