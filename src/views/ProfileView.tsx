import React from 'react';
import {ArrowLeft, ChevronLeft} from 'lucide-react';
import {useApp} from '../context/AppContext.js';
import {SocialProfile} from '../components/settings/SocialProfile.js';
import { useAppearance } from '../lib/appearance.js';
export function ProfileView({id,fromRecap}:{id?:string;fromRecap?:boolean}){const {navigate}=useApp();const spotify=useAppearance().style==='spotify';return <div className="page-stack profile-page"><header><button className="player-icon outlined-icon" aria-label="Back" onClick={()=>navigate(fromRecap ? {type:'recap'} : {type:id?'search':'home'})}>{spotify ? <ChevronLeft size={25}/> : <ArrowLeft size={22}/>}</button></header><SocialProfile initialProfileId={id}/></div>;}
